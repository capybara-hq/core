/**
 * The extension Engine guard's per-node capacity (isolation capacity spec §4 "Engine and nodes",
 * plan task 3.1b): the sandbox budget and limits computed from the node, the resources of each
 * sandbox class, admission of live sandboxes with a floor per live owner, and the launch
 * scheduler with a fair share per owner.
 *
 * Everything here is the guard's own state for its node (one guard per node, decision D2). It is
 * rebuilt from the Engine inventory when the guard starts, and holds no timer except a waiting
 * launch's deadline.
 */

export const SANDBOX_CLASSES = ["standard", "stream", "control"] as const;
export type SandboxClass = (typeof SANDBOX_CLASSES)[number];
export const LAUNCH_PRIORITIES = ["demand", "prewarm"] as const;
export type LaunchPriority = (typeof LAUNCH_PRIORITIES)[number];

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** Upper bound of `maxSandboxes`, whatever the node. */
export const MAX_SANDBOXES_LIMIT = 4_096;
/** Upper bound of an explicit concurrent launch limit. */
export const MAX_LAUNCHES_LIMIT = 64;
/**
 * An owner that holds no sandbox and started no launch for this long no longer counts for the
 * floors. Reading the budget or attaching does not keep an owner live.
 */
export const OWNER_LIVE_MS = 30_000;
/** Owners beyond this many live ones get no floor: they share what is left, first come. */
export const MAX_FLOOR_OWNERS = 64;
/** How long a launch may wait for a slot before it is refused. */
export const LAUNCH_WAIT_MS = 5_000;
/** Waiting launches held per concurrent launch slot; beyond that a launch is refused at once. */
const WAITERS_PER_SLOT = 4;

/** Memory and CPU of one sandbox. */
export interface ClassResources {
  memoryBytes: number;
  nanoCpus: number;
}

/** The guard's limits for its node. */
export interface GuardCapacity {
  nodeMemoryBytes: number;
  nodeCpus: number;
  budgetBytes: number;
  maxSandboxes: number;
  maxLaunches: number;
  classes: Readonly<Record<SandboxClass, ClassResources>>;
}

const DEFAULT_CLASSES: Readonly<Record<SandboxClass, ClassResources>> = {
  standard: { memoryBytes: 192 * MIB, nanoCpus: 500_000_000 },
  control: { memoryBytes: 192 * MIB, nanoCpus: 500_000_000 },
  stream: { memoryBytes: 384 * MIB, nanoCpus: 1_000_000_000 },
};
const DEFAULT_BUDGET_PERCENT = 50;
const MIN_CLASS_MEMORY = 64 * MIB;

/** A size such as `8GiB` or `6144MiB`, in bytes; undefined when it is not one. */
function size(value: string): number | undefined {
  const m = /^([1-9][0-9]{0,6})(MiB|GiB)$/.exec(value);
  if (!m) return undefined;
  return Number(m[1]) * (m[2] === "GiB" ? GIB : MIB);
}

function invalid(name: string, rule: string): never {
  throw new Error(`The extension Engine guard setting ${name} is invalid: ${rule}`);
}

function parseBudgetBytes(
  env: Readonly<Record<string, string | undefined>>,
  memTotal: number,
): number {
  const budgetSetting = env.EXTENSION_ENGINE_SANDBOX_BUDGET;
  if (budgetSetting === undefined) return Math.floor((memTotal * DEFAULT_BUDGET_PERCENT) / 100);
  const percent = /^([1-9][0-9]?)%$/.exec(budgetSetting);
  if (percent) {
    const p = Number(percent[1]);
    if (p < 10 || p > 90) invalid("EXTENSION_ENGINE_SANDBOX_BUDGET", "a percentage of 10–90%");
    return Math.floor((memTotal * p) / 100);
  }
  const absolute = size(budgetSetting);
  if (absolute !== undefined) {
    if (absolute > memTotal)
      invalid("EXTENSION_ENGINE_SANDBOX_BUDGET", "more than the Engine's memory");
    return absolute;
  }
  invalid("EXTENSION_ENGINE_SANDBOX_BUDGET", "a percentage (50%) or a size (8GiB, 6144MiB)");
}

function parseClassResources(
  env: Readonly<Record<string, string | undefined>>,
  cls: SandboxClass,
  budgetBytes: number,
  ncpu: number,
): ClassResources {
  const key = cls.toUpperCase();
  const memoryName = `EXTENSION_ENGINE_${key}_MEMORY`;
  const cpusName = `EXTENSION_ENGINE_${key}_CPUS`;
  let { memoryBytes, nanoCpus } = DEFAULT_CLASSES[cls];
  const memory = env[memoryName];
  if (memory !== undefined) {
    const bytes = size(memory);
    if (bytes === undefined || bytes < MIN_CLASS_MEMORY || bytes > budgetBytes / 4)
      invalid(memoryName, "a size from 64MiB to a quarter of the sandbox budget");
    memoryBytes = bytes;
  }
  const cpus = env[cpusName];
  if (cpus !== undefined) {
    const value = /^[0-9]{1,3}(\.[0-9]{1,2})?$/.test(cpus) ? Number(cpus) : Number.NaN;
    if (!(value >= 0.1 && value <= ncpu)) invalid(cpusName, `0.1 to the node's ${ncpu} CPUs`);
    nanoCpus = Math.round(value * 1e9);
  }
  if (memoryBytes > budgetBytes)
    invalid("EXTENSION_ENGINE_SANDBOX_BUDGET", `smaller than one ${cls} sandbox`);
  return { memoryBytes, nanoCpus };
}

/**
 * The guard's capacity from its environment and the node its Engine reports (`MemTotal`, `NCPU`
 * of `/info`). Every unset value is computed from the node; an invalid value fails startup with the
 * variable named.
 */
export function guardCapacity(
  env: Readonly<Record<string, string | undefined>>,
  node: { memTotal: unknown; ncpu: unknown },
): GuardCapacity {
  const { memTotal, ncpu } = node;
  if (
    typeof memTotal !== "number" ||
    !Number.isSafeInteger(memTotal) ||
    memTotal <= 0 ||
    typeof ncpu !== "number" ||
    !Number.isSafeInteger(ncpu) ||
    ncpu <= 0
  )
    throw new Error("The extension Engine did not report its memory and CPUs");
  const budgetBytes = parseBudgetBytes(env, memTotal);
  const classes = {} as Record<SandboxClass, ClassResources>;
  for (const cls of SANDBOX_CLASSES) {
    classes[cls] = parseClassResources(env, cls, budgetBytes, ncpu);
  }
  const integer = (name: string, max: number, fallback: number): number => {
    const value = env[name];
    if (value === undefined) return fallback;
    const n = /^[1-9][0-9]{0,4}$/.test(value) ? Number(value) : 0;
    if (n < 1 || n > max) invalid(name, `a whole number from 1 to ${max}`);
    return n;
  };
  const maxSandboxes = integer(
    "EXTENSION_ENGINE_MAX_SANDBOXES",
    MAX_SANDBOXES_LIMIT,
    Math.min(MAX_SANDBOXES_LIMIT, Math.floor(budgetBytes / classes.standard.memoryBytes)),
  );
  const maxLaunches = integer(
    "EXTENSION_ENGINE_MAX_CONCURRENT_LAUNCHES",
    MAX_LAUNCHES_LIMIT,
    Math.min(8, Math.max(2, 2 * ncpu)),
  );
  return {
    nodeMemoryBytes: memTotal,
    nodeCpus: ncpu,
    budgetBytes,
    maxSandboxes,
    maxLaunches,
    classes,
  };
}

/** Why a sandbox was not admitted: the count (`sandboxes`) or the memory budget (`budget`). */
export type SandboxRefusal = "sandboxes" | "budget";

/** What the node budget route reports to an owner. */
export interface NodeBudgetView {
  memoryBytes: number;
  budgetBytes: number;
  reservedBytes: number;
  sandboxes: number;
  maxSandboxes: number;
  liveOwners: number;
  /** Includes live supervisors and charges without a confirmed session end. */
  unended: { sandboxes: number; reservedBytes: number };
  owner: { sandboxes: number; reservedBytes: number; floorSandboxes: number; floorBytes: number };
  /** Whether a sandbox of each class would be admitted for this owner now. */
  admits: Record<SandboxClass, boolean>;
  launches: { max: number; active: number; waiting: number };
  classes: Record<SandboxClass, { memoryBytes: number; cpus: number }>;
}

interface Reservation {
  owner: string;
  bytes: number;
  token: number;
  confirmed?: { id: string; session: string; ended: boolean };
}

/**
 * Live sandboxes by vault path, with their owner and reserved memory (the class limit), and the
 * owners' recent launches. Admission checks the count against `maxSandboxes` and the reserved
 * memory against the budget, each keeping the unused part of every other live owner's floor
 * (`limit / live owners`) free. Above the floors it is first come, first served.
 *
 * An owner is live while it holds a sandbox or started a launch within {@link OWNER_LIVE_MS}, so
 * an idle kernel keeps no floor and a busy one can use the whole node. Owners are self-declared
 * (the hash of the owner header): the guard trusts every caller on its internal network, which
 * only kernels reach. At most {@link MAX_FLOOR_OWNERS} live owners get a floor, the earliest first.
 */
export class SandboxAdmission {
  private readonly held = new Map<string, Reservation>();
  private nextToken = 0;
  private cursor = 0;
  /** Owner → its last launch; in first-launch order (a re-launch keeps the owner's position). */
  private readonly launchedAt = new Map<string, number>();

  constructor(
    readonly capacity: GuardCapacity,
    private readonly now: () => number = Date.now,
  ) {}

  /** The owner started a launch: live for {@link OWNER_LIVE_MS} from now. */
  launched(owner: string): void {
    this.launchedAt.set(owner, this.now());
  }

  has(path: string): boolean {
    return this.held.has(path);
  }

  /** Reserves `path` for `owner` (a launch), or says why not. A held path is `held`. */
  reserve(path: string, owner: string, cls: SandboxClass): "held" | SandboxRefusal | "reserved" {
    if (this.held.has(path)) return "held";
    const refusal = this.refusal(owner, this.capacity.classes[cls].memoryBytes);
    if (refusal) return refusal;
    this.held.set(path, {
      owner,
      bytes: this.capacity.classes[cls].memoryBytes,
      token: ++this.nextToken,
    });
    // Only an admitted launch makes its owner live: a refused one does not take a floor share
    // (#1838 review L1).
    this.launched(owner);
    return "reserved";
  }

  confirm(path: string, id: string, session: string): void {
    const charge = this.held.get(path);
    if (charge) charge.confirmed = { id, session, ended: false };
  }

  /** An end covers only the sender's already confirmed launches in this incarnation. */
  endSession(owner: string, session: string): void {
    for (const charge of this.held.values()) {
      if (charge.owner === owner && charge.confirmed?.session === session)
        charge.confirmed.ended = true;
    }
  }

  /** Rotate past inconclusive inspections. A recent launch still protects the owner's floor. */
  departed(limit: number) {
    const cutoff = this.now() - OWNER_LIVE_MS;
    const eligible = [];
    for (const [path, { owner, confirmed }] of this.held) {
      if (!confirmed?.ended || (this.launchedAt.get(owner) ?? -Infinity) >= cutoff) continue;
      eligible.push({ path, owner, id: confirmed.id });
    }
    const start = this.cursor % (eligible.length || 1);
    this.cursor = start + limit;
    return [...eligible.slice(start), ...eligible.slice(0, start)].slice(0, limit);
  }

  unended() {
    let sandboxes = 0;
    let reservedBytes = 0;
    for (const charge of this.held.values()) {
      if (charge.confirmed?.ended) continue;
      sandboxes++;
      reservedBytes += charge.bytes;
    }
    return { sandboxes, reservedBytes };
  }

  /** Records a sandbox found in the Engine inventory at startup (never refused). */
  restore(path: string, owner: string, cls: SandboxClass): void {
    this.held.set(path, {
      owner,
      bytes: this.capacity.classes[cls].memoryBytes,
      token: ++this.nextToken,
    });
  }

  /** Point-in-time snapshot of held reservations with their generation tokens for safe reconciliation. */
  snapshot(): Array<{ path: string; owner: string; token: number; id?: string }> {
    const out: Array<{ path: string; owner: string; token: number; id?: string }> = [];
    for (const [path, { owner, token, confirmed }] of this.held) {
      out.push({ path, owner, token, ...(confirmed && { id: confirmed.id }) });
    }
    return out;
  }

  /** True while `path` still holds the exact reservation captured in an earlier snapshot. */
  hasToken(path: string, token: number): boolean {
    return this.held.get(path)?.token === token;
  }

  release(path: string): void {
    this.held.delete(path);
  }

  /** The live owners, holders first, then by first launch; recent launches only. */
  liveOwners(): string[] {
    const cutoff = this.now() - OWNER_LIVE_MS;
    for (const [owner, at] of this.launchedAt) if (at < cutoff) this.launchedAt.delete(owner);
    const owners = new Set<string>();
    for (const { owner } of this.held.values()) owners.add(owner);
    for (const owner of this.launchedAt.keys()) owners.add(owner);
    return [...owners];
  }

  /**
   * The owners that get a floor when `owner` asks: the first {@link MAX_FLOOR_OWNERS} live ones,
   * plus `owner` itself while there is room for it among them.
   */
  private floorOwners(owner: string): string[] {
    const live = this.liveOwners().slice(0, MAX_FLOOR_OWNERS);
    if (!live.includes(owner) && live.length < MAX_FLOOR_OWNERS) live.push(owner);
    return live;
  }

  /** The node budget as `owner` sees it. */
  view(owner: string, launches: NodeBudgetView["launches"]): NodeBudgetView {
    const { capacity } = this;
    const owners = this.floorOwners(owner);
    const floored = owners.includes(owner);
    const mine = this.usage(owner);
    const total = this.total();
    const admits = {} as Record<SandboxClass, boolean>;
    const classes = {} as NodeBudgetView["classes"];
    for (const cls of SANDBOX_CLASSES) {
      admits[cls] = this.refusal(owner, capacity.classes[cls].memoryBytes) === undefined;
      classes[cls] = {
        memoryBytes: capacity.classes[cls].memoryBytes,
        cpus: capacity.classes[cls].nanoCpus / 1e9,
      };
    }
    return {
      memoryBytes: capacity.nodeMemoryBytes,
      budgetBytes: capacity.budgetBytes,
      reservedBytes: total.bytes,
      sandboxes: total.count,
      maxSandboxes: capacity.maxSandboxes,
      liveOwners: owners.length,
      unended: this.unended(),
      owner: {
        sandboxes: mine.count,
        reservedBytes: mine.bytes,
        floorSandboxes: floored ? Math.floor(capacity.maxSandboxes / owners.length) : 0,
        floorBytes: floored ? Math.floor(capacity.budgetBytes / owners.length) : 0,
      },
      admits,
      launches,
      classes,
    };
  }

  private usage(owner: string): { count: number; bytes: number } {
    let count = 0;
    let bytes = 0;
    for (const entry of this.held.values()) {
      if (entry.owner !== owner) continue;
      count++;
      bytes += entry.bytes;
    }
    return { count, bytes };
  }

  private total(): { count: number; bytes: number } {
    let bytes = 0;
    for (const entry of this.held.values()) bytes += entry.bytes;
    return { count: this.held.size, bytes };
  }

  private refusal(owner: string, bytes: number): SandboxRefusal | undefined {
    const { maxSandboxes, budgetBytes } = this.capacity;
    const owners = this.floorOwners(owner);
    const floorCount = Math.floor(maxSandboxes / owners.length);
    const floorBytes = Math.floor(budgetBytes / owners.length);
    let keptCount = 0;
    let keptBytes = 0;
    for (const other of owners) {
      if (other === owner) continue;
      const used = this.usage(other);
      keptCount += Math.max(0, floorCount - used.count);
      keptBytes += Math.max(0, floorBytes - used.bytes);
    }
    const total = this.total();
    if (total.count + 1 + keptCount > maxSandboxes) return "sandboxes";
    if (total.bytes + bytes + keptBytes > budgetBytes) return "budget";
    return undefined;
  }
}

interface Waiter {
  owner: string;
  priority: LaunchPriority;
  arrived: number;
  grant: (release: (() => void) | undefined) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Detaches the waiter's abort listener. */
  detach: () => void;
}

/** Timers for {@link LaunchScheduler} (a test seam). */
export interface SchedulerTimers {
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
}

/**
 * Concurrent launch slots of the node. A launch that finds no slot waits up to
 * {@link LAUNCH_WAIT_MS}. When a slot frees, waiting `demand` launches go before `prewarm`
 * ones, and among them the owner holding the fewest slots goes first (then arrival order), so the
 * owners take turns. `prewarm` launches hold at most `max − ceil(max / 4)` slots, so a cold start
 * always finds one within a launch's duration. While other owners wait, an owner holds at most
 * `ceil(max / waiting owners)` slots.
 *
 * The wait queue holds at most `4 × max` launches, and each owner at most
 * `max(2, ceil(4 × max / live owners))`. A `demand` launch that finds either full takes the place
 * of a waiting `prewarm` one (its own owner's when its own share is full, else the newest of the
 * owner waiting most), which is refused at once; a `prewarm` launch is refused. A waiter whose
 * caller gave up (`signal`) leaves the queue.
 */
export class LaunchScheduler {
  private readonly active = new Map<string, number>();
  private activeTotal = 0;
  private activePrewarm = 0;
  private readonly waiting: Waiter[] = [];
  private arrivals = 0;

  constructor(
    readonly max: number,
    private readonly timers: SchedulerTimers = { setTimeout, clearTimeout },
    private readonly waitMs = LAUNCH_WAIT_MS,
    /** The node's live owners (`SandboxAdmission.liveOwners`), for each owner's wait share. */
    private readonly liveOwners: () => number = () => 1,
  ) {}

  /** Slots `prewarm` launches may hold together. */
  get prewarmMax(): number {
    return this.max === 1 ? 1 : this.max - Math.ceil(this.max / 4);
  }

  /** Waiting launches one owner may hold. */
  get ownerWaitMax(): number {
    return Math.max(2, Math.ceil((WAITERS_PER_SLOT * this.max) / Math.max(1, this.liveOwners())));
  }

  stats(): { max: number; active: number; waiting: number } {
    return { max: this.max, active: this.activeTotal, waiting: this.waiting.length };
  }

  /**
   * A slot for one launch: resolves with its release, or undefined when none freed within the
   * wait, the queue had no place for it, a demand launch took its place, or `signal` aborted.
   */
  acquire(
    owner: string,
    priority: LaunchPriority,
    signal?: AbortSignal,
  ): Promise<(() => void) | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined);
    if (this.grantable(owner, priority)) return Promise.resolve(this.take(owner, priority));
    const mine = this.waiting.filter((w) => w.owner === owner);
    const ownFull = mine.length >= this.ownerWaitMax;
    const allFull = this.waiting.length >= WAITERS_PER_SLOT * this.max;
    if (ownFull || allFull) {
      if (priority !== "demand") return Promise.resolve(undefined);
      const victim = ownFull ? this.newestPrewarm(mine) : this.newestPrewarmOfBusiest();
      if (!victim) return Promise.resolve(undefined);
      this.leave(victim);
      victim.grant(undefined);
    }
    return new Promise((resolve) => {
      const onAbort = () => {
        if (!this.leave(waiter)) return;
        resolve(undefined);
        this.pump();
      };
      const waiter: Waiter = {
        owner,
        priority,
        arrived: this.arrivals++,
        grant: resolve,
        timer: this.timers.setTimeout(() => {
          if (!this.leave(waiter)) return;
          resolve(undefined);
          // a waiter that leaves can lift another owner's share cap
          this.pump();
        }, this.waitMs),
        detach: () => signal?.removeEventListener("abort", onAbort),
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(waiter);
    });
  }

  /** Removes a waiter (its timer and abort listener); false when it already left. */
  private leave(waiter: Waiter): boolean {
    const at = this.waiting.indexOf(waiter);
    if (at < 0) return false;
    this.waiting.splice(at, 1);
    this.timers.clearTimeout(waiter.timer);
    waiter.detach();
    return true;
  }

  private newestPrewarm(waiters: readonly Waiter[]): Waiter | undefined {
    return waiters.filter((w) => w.priority === "prewarm").sort((a, b) => b.arrived - a.arrived)[0];
  }

  /** The newest waiting prewarm of the owner with the most waiters. */
  private newestPrewarmOfBusiest(): Waiter | undefined {
    const byOwner = new Map<string, Waiter[]>();
    for (const w of this.waiting) {
      if (w.priority !== "prewarm") continue;
      byOwner.set(w.owner, [...(byOwner.get(w.owner) ?? []), w]);
    }
    const busiest = [...byOwner.values()].sort((a, b) => b.length - a.length)[0];
    return busiest && this.newestPrewarm(busiest);
  }

  private grantable(owner: string, priority: LaunchPriority): boolean {
    if (this.activeTotal >= this.max) return false;
    if (priority === "prewarm" && this.activePrewarm >= this.prewarmMax) return false;
    const owners = new Set(this.waiting.map((w) => w.owner));
    owners.add(owner);
    if (owners.size > 1 && (this.active.get(owner) ?? 0) >= Math.ceil(this.max / owners.size))
      return false;
    return true;
  }

  private take(owner: string, priority: LaunchPriority): () => void {
    this.activeTotal++;
    if (priority === "prewarm") this.activePrewarm++;
    this.active.set(owner, (this.active.get(owner) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeTotal--;
      if (priority === "prewarm") this.activePrewarm--;
      const left = (this.active.get(owner) ?? 1) - 1;
      if (left <= 0) this.active.delete(owner);
      else this.active.set(owner, left);
      this.pump();
    };
  }

  private pump(): void {
    for (;;) {
      const next = this.waiting
        .filter((w) => this.grantable(w.owner, w.priority))
        .sort(
          (a, b) =>
            (a.priority === "demand" ? 0 : 1) - (b.priority === "demand" ? 0 : 1) ||
            (this.active.get(a.owner) ?? 0) - (this.active.get(b.owner) ?? 0) ||
            a.arrived - b.arrived,
        )[0];
      if (!next) return;
      this.leave(next);
      next.grant(this.take(next.owner, next.priority));
    }
  }
}
