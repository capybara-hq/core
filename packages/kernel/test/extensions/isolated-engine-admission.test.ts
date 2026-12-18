import { mkdir, mkdtemp, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type GuardCapacity,
  guardCapacity,
  LaunchScheduler,
  MAX_FLOOR_OWNERS,
  OWNER_LIVE_MS,
  SandboxAdmission,
  type SchedulerTimers,
} from "../../src/extensions/isolated/engine-admission.js";
import {
  extensionContainerOptions,
  LANE_CPU_PERIOD_US,
  laneCpuQuota,
} from "../../src/extensions/isolated/engine-policy.js";
import { EngineVaults, VAULT_CLASS_FILE } from "../../src/extensions/isolated/engine-vaults.js";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

describe("guard capacity from the node (plan task 3.1b)", () => {
  it.each(["standard", "stream", "control"] as const)(
    "passes the guard's %s limits and node bounds to PID 1",
    (cls) => {
      const capacity = guardCapacity(
        {
          EXTENSION_ENGINE_CONTROL_MEMORY: "512MiB",
          EXTENSION_ENGINE_CONTROL_CPUS: "1.25",
        },
        { memTotal: 8 * GIB, ncpu: 4 },
      );
      const { Cmd, HostConfig } = extensionContainerOptions("image", [], "owner", cls, capacity);
      const { memoryBytes, nanoCpus } = capacity.classes[cls];
      expect(HostConfig).toMatchObject({
        Memory: memoryBytes,
        CpuPeriod: LANE_CPU_PERIOD_US,
        CpuQuota: (nanoCpus / 1e9) * LANE_CPU_PERIOD_US,
      });
      expect(HostConfig).not.toHaveProperty("NanoCpus");
      expect(Cmd).toEqual([String(memoryBytes), String(nanoCpus), String(4 * GIB), "4"]);
    },
  );

  it("limits CPUs over a 10 ms CFS period, never above the class (#1519)", () => {
    // A lane out of quota waits at most for the rest of a 10 ms period, not of Docker's 100 ms.
    expect(LANE_CPU_PERIOD_US).toBe(10_000);
    expect(laneCpuQuota(500_000_000)).toBe(5_000);
    expect(laneCpuQuota(1_250_000_000)).toBe(12_500);
    // The smallest class the sandbox accepts (0.1 CPU) keeps the kernel's 1 ms minimum quota.
    expect(laneCpuQuota(100_000_000)).toBe(1_000);
    // Below it Docker would read the quota as unlimited: refused (review L4).
    for (const nanoCpus of [99_999_999, 50_000, 0, -1, Number.NaN])
      expect(() => laneCpuQuota(nanoCpus)).toThrow(/CPU quota below 1000/);
    // Rounds down: the sandbox's own check refuses a quota above its class.
    expect(laneCpuQuota(333_333_333)).toBe(3_333);
    expect(3_333 * 1e9).toBeLessThanOrEqual(LANE_CPU_PERIOD_US * 333_333_333);
  });

  it("computes every default from the Engine's memory and CPUs", () => {
    const prod = guardCapacity({}, { memTotal: Math.round(15.1 * GIB), ncpu: 4 });
    expect(prod.budgetBytes).toBe(Math.floor(Math.round(15.1 * GIB) / 2));
    expect(prod.maxSandboxes).toBe(40);
    expect(prod.maxLaunches).toBe(8);
    expect(guardCapacity({}, { memTotal: 8 * GIB, ncpu: 2 })).toMatchObject({
      budgetBytes: 4 * GIB,
      maxSandboxes: 21,
      maxLaunches: 4,
    });
    expect(guardCapacity({}, { memTotal: 64 * GIB, ncpu: 16 })).toMatchObject({
      maxSandboxes: 170,
      maxLaunches: 8,
    });
    expect(guardCapacity({}, { memTotal: 4 * GIB, ncpu: 1 }).maxLaunches).toBe(2);
    // the hard maximum holds on a very large node
    expect(guardCapacity({}, { memTotal: 2048 * GIB, ncpu: 64 }).maxSandboxes).toBe(4096);
  });

  it("sizes the classes, standard and control unchanged and stream larger", () => {
    const { classes } = guardCapacity({}, { memTotal: 8 * GIB, ncpu: 2 });
    expect(classes).toEqual({
      standard: { memoryBytes: 192 * MIB, nanoCpus: 500_000_000 },
      control: { memoryBytes: 192 * MIB, nanoCpus: 500_000_000 },
      stream: { memoryBytes: 384 * MIB, nanoCpus: 1_000_000_000 },
    });
  });

  it("takes a percentage or an absolute budget and explicit limits", () => {
    const node = { memTotal: 16 * GIB, ncpu: 4 };
    expect(guardCapacity({ EXTENSION_ENGINE_SANDBOX_BUDGET: "25%" }, node).budgetBytes).toBe(
      4 * GIB,
    );
    expect(guardCapacity({ EXTENSION_ENGINE_SANDBOX_BUDGET: "6144MiB" }, node).maxSandboxes).toBe(
      32,
    );
    expect(
      guardCapacity(
        {
          EXTENSION_ENGINE_SANDBOX_BUDGET: "8GiB",
          EXTENSION_ENGINE_MAX_SANDBOXES: "10",
          EXTENSION_ENGINE_MAX_CONCURRENT_LAUNCHES: "3",
          EXTENSION_ENGINE_STREAM_MEMORY: "512MiB",
          EXTENSION_ENGINE_STREAM_CPUS: "1.5",
        },
        node,
      ),
    ).toMatchObject({
      budgetBytes: 8 * GIB,
      maxSandboxes: 10,
      maxLaunches: 3,
      classes: { stream: { memoryBytes: 512 * MIB, nanoCpus: 1_500_000_000 } },
    });
  });

  it("refuses an invalid setting by name instead of guessing", () => {
    const node = { memTotal: 8 * GIB, ncpu: 2 };
    for (const [name, value] of [
      ["EXTENSION_ENGINE_SANDBOX_BUDGET", "95%"],
      ["EXTENSION_ENGINE_SANDBOX_BUDGET", "5%"],
      ["EXTENSION_ENGINE_SANDBOX_BUDGET", "9GiB"],
      ["EXTENSION_ENGINE_SANDBOX_BUDGET", "half"],
      ["EXTENSION_ENGINE_STANDARD_MEMORY", "32MiB"],
      ["EXTENSION_ENGINE_STREAM_MEMORY", "2GiB"],
      ["EXTENSION_ENGINE_CONTROL_CPUS", "4"],
      ["EXTENSION_ENGINE_CONTROL_CPUS", "0.05"],
      ["EXTENSION_ENGINE_MAX_SANDBOXES", "5000"],
      ["EXTENSION_ENGINE_MAX_SANDBOXES", "0"],
      ["EXTENSION_ENGINE_MAX_CONCURRENT_LAUNCHES", "65"],
    ] as const) {
      expect(() => guardCapacity({ [name]: value }, node), `${name}=${value}`).toThrow(name);
    }
    expect(() => guardCapacity({}, { memTotal: undefined, ncpu: 2 })).toThrow(/memory and CPUs/);
  });
});

/** 1 GiB budget: 5 standard sandboxes by count (192 MiB each), stream sandboxes 384 MiB. */
const small = (over: Partial<GuardCapacity> = {}): GuardCapacity => ({
  ...guardCapacity({ EXTENSION_ENGINE_SANDBOX_BUDGET: "1GiB" }, { memTotal: 8 * GIB, ncpu: 2 }),
  ...over,
});

describe("sandbox admission", () => {
  it("refuses at the sandbox count and at the memory budget", () => {
    const admission = new SandboxAdmission(small());
    for (let i = 0; i < 5; i++)
      expect(admission.reserve(`v${i}`, "a", "standard")).toBe("reserved");
    expect(admission.reserve("v5", "a", "standard")).toBe("sandboxes");
    const memory = new SandboxAdmission(small({ maxSandboxes: 100 }));
    expect(memory.reserve("s1", "a", "stream")).toBe("reserved");
    expect(memory.reserve("s2", "a", "stream")).toBe("reserved");
    // 768 MiB reserved: a third stream sandbox would pass the 1 GiB budget
    expect(memory.reserve("s3", "a", "stream")).toBe("budget");
    expect(memory.reserve("s3", "a", "standard")).toBe("reserved");
    expect(memory.reserve("s3", "a", "standard")).toBe("held");
    memory.release("s1");
    expect(memory.reserve("s4", "a", "stream")).toBe("reserved");
  });

  it("keeps each other live owner's unused floor free", () => {
    let now = 0;
    const admission = new SandboxAdmission(small({ maxSandboxes: 4 }), () => now);
    // b just started a launch: two live owners, a floor of 2 sandboxes each
    admission.launched("b");
    expect(admission.reserve("a1", "a", "standard")).toBe("reserved");
    expect(admission.reserve("a2", "a", "standard")).toBe("reserved");
    expect(admission.reserve("a3", "a", "standard")).toBe("sandboxes");
    expect(admission.reserve("b1", "b", "standard")).toBe("reserved");
    expect(admission.reserve("b2", "b", "standard")).toBe("reserved");
    now += 1;
    expect(admission.view("a", { max: 2, active: 0, waiting: 0 }).owner).toEqual({
      sandboxes: 2,
      reservedBytes: 2 * 192 * MIB,
      floorSandboxes: 2,
      floorBytes: Math.floor(GIB / 2),
    });
  });

  it("does not count an owner whose launches were all refused as live (#1838 review L1)", () => {
    const now = 0;
    const admission = new SandboxAdmission(small({ maxSandboxes: 4 }), () => now);
    for (let i = 1; i <= 4; i++) {
      expect(admission.reserve(`a${i}`, "a", "standard")).toBe("reserved");
    }
    // b asks while the node is full: refused, and it takes no floor share from a.
    expect(admission.reserve("b1", "b", "standard")).toBe("sandboxes");
    expect(admission.liveOwners()).toEqual(["a"]);
    expect(admission.view("a", { max: 2, active: 0, waiting: 0 }).liveOwners).toBe(1);
    // An admitted launch does make its owner live.
    admission.release("a4");
    expect(admission.reserve("b1", "b", "standard")).toBe("reserved");
    expect(admission.liveOwners()).toEqual(["a", "b"]);
  });

  it("lets a busy replica use the whole node while another replica on it is idle (M2)", () => {
    let now = 0;
    const admission = new SandboxAdmission(small({ maxSandboxes: 4 }), () => now);
    // the idle replica only reads the budget: that keeps no floor
    admission.view("idle", { max: 2, active: 0, waiting: 0 });
    for (let i = 0; i < 4; i++) {
      now += 1_000;
      expect(admission.reserve(`busy${i}`, "busy", "standard")).toBe("reserved");
    }
    expect(admission.view("busy", { max: 2, active: 0, waiting: 0 })).toMatchObject({
      liveOwners: 1,
      sandboxes: 4,
    });
  });

  it("releases a vanished owner's floor once it holds nothing and launched nothing for 30 s", () => {
    let now = 0;
    const admission = new SandboxAdmission(small({ maxSandboxes: 4 }), () => now);
    admission.launched("old");
    expect(admission.reserve("a1", "a", "standard")).toBe("reserved");
    expect(admission.reserve("a2", "a", "standard")).toBe("reserved");
    // the old incarnation launched recently: its unused floor of 2 stays free
    expect(admission.reserve("a3", "a", "standard")).toBe("sandboxes");
    expect(admission.view("a", { max: 2, active: 0, waiting: 0 }).liveOwners).toBe(2);
    now += OWNER_LIVE_MS + 1;
    // a kernel restart left it silent: its floor is released and no longer thins a's share
    expect(admission.reserve("a3", "a", "standard")).toBe("reserved");
    expect(admission.reserve("a4", "a", "standard")).toBe("reserved");
    expect(admission.view("a", { max: 2, active: 0, waiting: 0 })).toMatchObject({
      liveOwners: 1,
      owner: { floorSandboxes: 4 },
    });
  });

  it("keeps a floor for an owner while it holds sandboxes, launching or not", () => {
    let now = 0;
    const admission = new SandboxAdmission(small({ maxSandboxes: 4 }), () => now);
    expect(admission.reserve("b1", "b", "standard")).toBe("reserved");
    now += OWNER_LIVE_MS + 1;
    // b holds one of its floor of 2: one more stays free for it
    expect(admission.reserve("a1", "a", "standard")).toBe("reserved");
    expect(admission.reserve("a2", "a", "standard")).toBe("reserved");
    expect(admission.reserve("a3", "a", "standard")).toBe("sandboxes");
  });

  it("gives a floor to at most 64 live owners; later ones share what is left", () => {
    const admission = new SandboxAdmission(small({ maxSandboxes: 4096, budgetBytes: 1024 * GIB }));
    for (let i = 0; i < MAX_FLOOR_OWNERS; i++) admission.launched(`o${i}`);
    expect(admission.view("late", { max: 2, active: 0, waiting: 0 })).toMatchObject({
      liveOwners: MAX_FLOOR_OWNERS,
      owner: { floorSandboxes: 0, floorBytes: 0 },
    });
    expect(admission.view("o0", { max: 2, active: 0, waiting: 0 }).owner.floorSandboxes).toBe(
      Math.floor(4096 / MAX_FLOOR_OWNERS),
    );
  });

  it("counts a silent owner's sandboxes against the node", () => {
    let now = 0;
    const admission = new SandboxAdmission(small({ maxSandboxes: 3 }), () => now);
    admission.restore("gone1", "gone", "standard");
    admission.restore("gone2", "gone", "stream");
    now += OWNER_LIVE_MS + 1;
    expect(admission.reserve("a1", "a", "standard")).toBe("reserved");
    expect(admission.reserve("a2", "a", "standard")).toBe("sandboxes");
    expect(admission.view("a", { max: 2, active: 0, waiting: 0 })).toMatchObject({
      reservedBytes: (192 + 384 + 192) * MIB,
      sandboxes: 3,
      admits: { standard: false, stream: false, control: false },
    });
  });
});

/** Timers the test fires by hand. */
function manualTimers() {
  const pending = new Map<number, () => void>();
  let next = 0;
  const timers: SchedulerTimers = {
    setTimeout: (fn) => {
      const id = next++;
      pending.set(id, fn);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (id) => {
      pending.delete(id as unknown as number);
    },
  };
  return {
    timers,
    fireAll: () => {
      const fns = [...pending.values()];
      pending.clear();
      for (const fn of fns) fn();
    },
    pending: () => pending.size,
  };
}

/** Records the order in which launches got their slot. */
function recorder(scheduler: LaunchScheduler) {
  const order: string[] = [];
  const releases = new Map<string, () => void>();
  const launch = (label: string, owner: string, priority: "demand" | "prewarm") => {
    const got = scheduler.acquire(owner, priority).then((release) => {
      if (release) {
        order.push(label);
        releases.set(label, release);
      }
      return release;
    });
    return got;
  };
  return { order, launch, release: (label: string) => releases.get(label)?.() };
}

describe("launch scheduler", () => {
  it("queues a launch until a slot frees, and refuses it once its wait ends", async () => {
    const t = manualTimers();
    const scheduler = new LaunchScheduler(2, t.timers);
    const r = recorder(scheduler);
    await r.launch("a1", "a", "demand");
    await r.launch("a2", "a", "demand");
    const third = r.launch("a3", "a", "demand");
    expect(scheduler.stats()).toEqual({ max: 2, active: 2, waiting: 1 });
    r.release("a1");
    expect(await third).toBeTypeOf("function");
    expect(r.order).toEqual(["a1", "a2", "a3"]);
    const fourth = r.launch("a4", "a", "demand");
    t.fireAll();
    expect(await fourth).toBeUndefined();
    expect(scheduler.stats().waiting).toBe(0);
  });

  it("refuses at once beyond four waiters per slot", async () => {
    const scheduler = new LaunchScheduler(1, manualTimers().timers);
    await scheduler.acquire("a", "demand");
    const waiting = Array.from({ length: 4 }, () => scheduler.acquire("a", "demand"));
    expect(await scheduler.acquire("a", "demand")).toBeUndefined();
    expect(scheduler.stats().waiting).toBe(waiting.length);
  });

  it("keeps a slot for demand, so a prewarm burst does not block a cold start", async () => {
    const scheduler = new LaunchScheduler(4, manualTimers().timers);
    expect(scheduler.prewarmMax).toBe(3);
    const r = recorder(scheduler);
    for (const label of ["p1", "p2", "p3"]) await r.launch(label, "a", "prewarm");
    const p4 = r.launch("p4", "a", "prewarm");
    expect(scheduler.stats()).toMatchObject({ active: 3, waiting: 1 });
    // another replica's cold start gets the kept slot at once
    expect(await r.launch("cold", "b", "demand")).toBeTypeOf("function");
    r.release("p1");
    await p4;
    expect(r.order).toEqual(["p1", "p2", "p3", "cold", "p4"]);
  });

  it("serves waiting demand before prewarm when a slot frees", async () => {
    const scheduler = new LaunchScheduler(2, manualTimers().timers);
    const r = recorder(scheduler);
    await r.launch("d1", "a", "demand");
    await r.launch("d2", "a", "demand");
    const warm = r.launch("warm", "a", "prewarm");
    const cold = r.launch("cold", "a", "demand");
    r.release("d1");
    await cold;
    r.release("d2");
    await warm;
    expect(r.order).toEqual(["d1", "d2", "cold", "warm"]);
  });

  it("does not refuse two replicas' simultaneous cold starts: the owners take turns (2.7c(b))", async () => {
    const t = manualTimers();
    const scheduler = new LaunchScheduler(2, t.timers);
    const r = recorder(scheduler);
    // both replicas warm up at once, three lanes each, against two slots
    const all = [
      r.launch("a1", "a", "demand"),
      r.launch("a2", "a", "demand"),
      r.launch("a3", "a", "demand"),
      r.launch("b1", "b", "demand"),
      r.launch("b2", "b", "demand"),
      r.launch("b3", "b", "demand"),
    ];
    // a holds both slots it took before b arrived; b waits, never refused
    await Promise.all(all.slice(0, 2));
    expect(r.order).toEqual(["a1", "a2"]);
    r.release("a1");
    await all[3];
    expect(r.order.at(-1)).toBe("b1");
    // each next slot goes to the owner holding fewer: they alternate
    r.release("a2");
    await all[2];
    r.release("b1");
    await all[4];
    r.release("a3");
    await all[5];
    expect(r.order).toEqual(["a1", "a2", "b1", "a3", "b2", "b3"]);
    expect(t.pending()).toBe(0);
    expect((await Promise.all(all)).every((release) => typeof release === "function")).toBe(true);
  });

  it("caps an owner at its share while another owner waits", async () => {
    const scheduler = new LaunchScheduler(4, manualTimers().timers);
    const r = recorder(scheduler);
    await r.launch("a1", "a", "demand");
    await r.launch("a2", "a", "demand");
    await r.launch("a3", "a", "demand");
    await r.launch("b1", "b", "demand");
    const b2 = r.launch("b2", "b", "demand");
    const a4 = r.launch("a4", "a", "demand");
    r.release("a1");
    await b2;
    // a holds 2 of 4 now and b waits no more, so a's next one may go
    r.release("b1");
    await a4;
    expect(r.order).toEqual(["a1", "a2", "a3", "b1", "b2", "a4"]);
  });

  it("caps each owner's waiting launches, so one owner's prewarm burst leaves room for another's demand (M1)", async () => {
    const t = manualTimers();
    // 2 slots, two live owners: each may hold max(2, ceil(8 / 2)) = 4 waiting launches
    const scheduler = new LaunchScheduler(2, t.timers, undefined, () => 2);
    expect(scheduler.ownerWaitMax).toBe(4);
    const r = recorder(scheduler);
    await r.launch("a1", "a", "demand");
    await r.launch("a2", "a", "demand");
    const burst = Array.from({ length: 6 }, (_, i) => r.launch(`p${i}`, "a", "prewarm"));
    // a's share holds four; the rest are refused at once (transient: the kernel queues them again)
    expect(scheduler.stats().waiting).toBe(4);
    expect(await burst[4]).toBeUndefined();
    expect(await burst[5]).toBeUndefined();
    // b's cold start still gets a place, and the first free slot
    const cold = r.launch("cold", "b", "demand");
    r.release("a1");
    await cold;
    expect(r.order).toEqual(["a1", "a2", "cold"]);
  });

  it("lets a demand launch take a waiting prewarm's place when the queue is full (M1)", async () => {
    const scheduler = new LaunchScheduler(1, manualTimers().timers);
    const r = recorder(scheduler);
    await r.launch("a1", "a", "demand");
    const warm = Array.from({ length: 4 }, (_, i) => r.launch(`p${i}`, "a", "prewarm"));
    expect(scheduler.stats().waiting).toBe(4);
    const cold = r.launch("cold", "b", "demand");
    // the newest prewarm made room: refused at once, the demand waits in its place
    expect(await warm[3]).toBeUndefined();
    expect(scheduler.stats().waiting).toBe(4);
    r.release("a1");
    await cold;
    expect(r.order).toEqual(["a1", "cold"]);
    // with the queue full again, a prewarm finds no place to take
    void r.launch("p4", "a", "prewarm");
    expect(scheduler.stats().waiting).toBe(4);
    expect(await r.launch("late", "c", "prewarm")).toBeUndefined();
  });

  it("drops a waiter whose caller gave up, and never grants it (M3)", async () => {
    const t = manualTimers();
    const scheduler = new LaunchScheduler(1, t.timers);
    const held = await scheduler.acquire("a", "demand");
    const gone = new AbortController();
    const waiting = scheduler.acquire("b", "demand", gone.signal);
    expect(scheduler.stats().waiting).toBe(1);
    gone.abort();
    expect(await waiting).toBeUndefined();
    expect(scheduler.stats()).toMatchObject({ active: 1, waiting: 0 });
    expect(t.pending()).toBe(0);
    held?.();
    expect(scheduler.stats().active).toBe(0);
    expect(await scheduler.acquire("b", "demand", AbortSignal.abort())).toBeUndefined();
  });
});

describe("vault recovery with the class file (#1838 review L2)", () => {
  const owner = "a".repeat(64);
  const sandbox = (n: number) => `capybara-extension-0000000${n}-0000-0000-0000-000000000000`;

  it("reads a vault's class back, falls back to standard, and sweeps it with its vault", async () => {
    const state = await realpath(await mkdtemp(join(tmpdir(), "vault-class-")));
    try {
      await mkdir(join(state, "stage"), { mode: 0o755 });
      const ownerDir = join(state, "binds", owner);
      await mkdir(ownerDir, { recursive: true, mode: 0o755 });
      const vault = async (n: number, cls?: string) => {
        const path = join(ownerDir, sandbox(n));
        await mkdir(path, { mode: 0o755 });
        if (cls !== undefined) {
          await writeFile(join(path, VAULT_CLASS_FILE), cls, { mode: 0o444 });
        }
        return path;
      };
      // A recent vault whose create may still be under way: reserved as the class it records.
      await vault(1, "stream");
      // A recent vault without the file (staged before it existed): reserved as standard.
      await vault(2);
      // An old vault with no container: abandoned, removed with its class file.
      const old = await vault(3, "standard");
      const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      await utimes(old, longAgo, longAgo);

      const admission = new SandboxAdmission(small({ maxSandboxes: 100 }));
      await new EngineVaults(state, admission).recover(new Map());

      const capacity = small({ maxSandboxes: 100 });
      expect(admission.view(owner, { max: 2, active: 0, waiting: 0 }).owner).toMatchObject({
        sandboxes: 2,
        reservedBytes: capacity.classes.stream.memoryBytes + capacity.classes.standard.memoryBytes,
      });
      expect((await readdir(ownerDir)).sort()).toEqual([sandbox(1), sandbox(2)]);
    } finally {
      await rm(state, { recursive: true, force: true });
    }
  });
});
