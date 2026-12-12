import { startTestRedis } from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createQueue } from "../../src/ctx/queue.js";
import { asPlatform, currentScope, withOrgScope } from "../../src/infra/database/org-scope.js";
import { gate } from "../helpers/runs.js";

let box: Awaited<ReturnType<typeof startTestRedis>>;
const queues: Array<{ close(): Promise<void> }> = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until `cond` holds (the old polling loop's 8 s budget); an error from `cond` surfaces. */
const until = (cond: () => boolean, ms = 8000) =>
  vi.waitFor(
    () => {
      if (!cond()) throw new Error("condition not met yet");
    },
    { timeout: ms },
  );
const mk = (ns: string, runWorkers = true) => {
  const q = createQueue(box.url, ns, { runWorkers });
  queues.push(q);
  return q;
};

beforeAll(async () => {
  box = await startTestRedis({ shared: true });
});
afterAll(async () => {
  await Promise.all(queues.map((q) => q.close()));
  await box.stop();
});

describe("ctx.queue", () => {
  it("a held worker consumes nothing until the start gate opens it", async () => {
    let open: (() => void) | undefined;
    const q = createQueue(box.url, "q-held", {
      runWorkers: true,
      startWorker: (run) => {
        open = run;
      },
    });
    queues.push(q);
    const got: unknown[] = [];
    q.define<{ n: number }>("work", async (d) => {
      got.push(d);
    });
    await q.add("work", { n: 1 });
    // the job waits in the queue: no worker runs it yet
    const queue = new Queue("cap.q-held.work", { connection: { url: box.url } });
    try {
      expect(await queue.getWaitingCount()).toBe(1);
    } finally {
      await queue.close();
    }
    expect(open).toBeDefined();
    expect(got).toEqual([]);
    open?.();
    await until(() => got.length === 1);
    expect(got[0]).toEqual({ n: 1 });
  });

  it("a job its permission refuses waits without spending its attempts, then runs once", async () => {
    let refusals = 0;
    const q = createQueue(box.url, "q-admit", {
      runWorkers: true,
      // more refusals than the job's three attempts
      admit: () => {
        if (refusals >= 5) return true;
        refusals += 1;
        return false;
      },
      admissionRetryMs: 50,
    });
    queues.push(q);
    const got: unknown[] = [];
    q.define<{ n: number }>("work", async (d) => {
      got.push(d);
    });
    await q.add("work", { n: 1 });
    await until(() => got.length === 1);
    expect(refusals).toBe(5);
    expect(got).toEqual([{ n: 1 }]);
  });

  it("define + add：handler 收到数据", async () => {
    const q = mk("q-basic");
    const got: unknown[] = [];
    q.define<{ n: number }>("work", async (d) => {
      got.push(d);
    });
    await q.add("work", { n: 1 });
    await until(() => got.length === 1);
    expect(got[0]).toEqual({ n: 1 });
  });

  it("uses the enqueue scope across replicas and ignores extension data and options", async () => {
    const producer = mk("q-scope", false);
    const consumer = mk("q-scope");
    const received = new Map<string, ReturnType<typeof currentScope>>();
    consumer.define<{ id: string; orgId: string }>("work", async (data) => {
      expect(data.orgId).toBe("org-b");
      received.set(data.id, currentScope());
    });
    const opts = { jobId: "scoped", capybaraScope: { kind: "org", orgId: "org-b" } };
    await withOrgScope("org-a", () => producer.add("work", { id: "org", orgId: "org-b" }, opts));
    await asPlatform("Sweep all organizations", () =>
      producer.add("work", { id: "platform", orgId: "org-b" }),
    );
    await producer.add("work", { id: "unscoped", orgId: "org-b" });

    const redis = new Redis(box.url);
    const legacy = new Queue("cap.q-scope.work", { connection: redis });
    try {
      await legacy.add("work", { id: "legacy", orgId: "org-b" });
      await until(() => received.size === 4);
      expect(received).toEqual(
        new Map<string, ReturnType<typeof currentScope>>([
          ["org", { kind: "org", orgId: "org-a" }],
          ["platform", { kind: "platform", reason: "Sweep all organizations" }],
          ["unscoped", undefined],
          ["legacy", undefined],
        ]),
      );
    } finally {
      await legacy.close();
      await redis.quit();
    }
  });

  it("delayMs：400ms 内未执行，1s 内执行", async () => {
    const q = mk("q-delay");
    let at = 0;
    const t0 = Date.now();
    q.define("d", async () => {
      at = Date.now() - t0;
    });
    await q.add("d", {}, { delayMs: 500 });
    await sleep(400);
    expect(at).toBe(0);
    await until(() => at > 0, 3000);
    expect(at).toBeGreaterThanOrEqual(450);
  });

  it("同 jobId 重复 add 只执行一次", async () => {
    const q = mk("q-dedup");
    let n = 0;
    q.define("j", async () => {
      n++;
    });
    await q.add("j", {}, { jobId: "same" });
    await q.add("j", {}, { jobId: "same" });
    await until(() => n >= 1);
    await sleep(500);
    expect(n).toBe(1);
  });

  it("name / jobId 含 ':' 抛 TypeError", async () => {
    const q = mk("q-val");
    await expect(q.add("a:b", {})).rejects.toThrow(TypeError);
    await expect(q.add("ab", {}, { jobId: "x:y" })).rejects.toThrow(/-/);
    expect(() => q.define("a:b", async () => {})).toThrow(TypeError);
  });

  it("runWorkers=false：add 成功但不执行；由另一实例消费", async () => {
    const producer = mk("q-role", false);
    let ran = 0;
    producer.define("r", async () => {
      ran++;
    });
    await producer.add("r", {});
    await sleep(500);
    expect(ran).toBe(0);
    const consumer = mk("q-role", true);
    let got = 0;
    consumer.define("r", async () => {
      got++;
    });
    await until(() => got === 1);
  });

  it("重复 define 同名抛错", () => {
    const q = mk("q-twice");
    q.define("x", async () => {});
    expect(() => q.define("x", async () => {})).toThrow(/already defined/);
  });

  it("失败任务会重试", async () => {
    const q = mk("q-retry");
    let n = 0;
    q.define("f", async () => {
      n++;
      if (n === 1) throw new Error("once");
    });
    await q.add("f", {});
    await until(() => n === 2, 10_000);
  });

  it("close 等待进行中的任务", async () => {
    const q = createQueue(box.url, "q-close", { runWorkers: true });
    let started = false;
    let done = false;
    q.define("s", async () => {
      started = true;
      await sleep(600);
      done = true;
    });
    await q.add("s", {});
    await until(() => started);
    await q.close();
    expect(done).toBe(true);
  });

  it("close 之后 add / define 抛 closed", async () => {
    const q = createQueue(box.url, "q-closed", { runWorkers: true });
    await q.close();
    await expect(q.add("x", {})).rejects.toThrow(/closed/);
    expect(() => q.define("x", async () => {})).toThrow(/closed/);
  });

  it("不同插件的 namespace/name 拼接相同也不串队列（feishu+bot-sync vs feishu-bot+sync）", async () => {
    const a = mk("feishu");
    const b = mk("feishu-bot");
    const gotA: unknown[] = [];
    const gotB: unknown[] = [];
    a.define("bot-sync", async (d) => {
      gotA.push(d);
    });
    b.define("sync", async (d) => {
      gotB.push(d);
    });
    await a.add("bot-sync", { from: "a" });
    await b.add("sync", { from: "b" });
    await until(() => gotA.length === 1 && gotB.length === 1);
    await sleep(300);
    expect(gotA).toEqual([{ from: "a" }]);
    expect(gotB).toEqual([{ from: "b" }]);
  });

  it("非法 namespace 抛 TypeError", () => {
    expect(() => createQueue(box.url, "a.b", { runWorkers: false })).toThrow(TypeError);
    expect(() => createQueue(box.url, "a:b", { runWorkers: false })).toThrow(TypeError);
  });
});

it("defers a final attempt without spending it only for local drain", async () => {
  const { ExtensionDrainingError } = await import("../../src/extensions/inflight.js");
  const { IsolatedRpcError } = await import("../../src/extensions/isolated/rpc.js");
  const q = mk("q-last");
  const inspect = new Queue("cap.q-last.work", { connection: { url: box.url } });
  const cleanup = vi.fn();
  let entered!: () => void;
  const claimed = new Promise<void>((r) => {
    entered = r;
  });
  let release!: () => void;
  const stop = new Promise<void>((r) => {
    release = r;
  });
  try {
    q.define<boolean>("work", async (local) => {
      if (!local) throw new IsolatedRpcError("draining");
      entered();
      try {
        await stop;
        throw new ExtensionDrainingError("q-last");
      } finally {
        cleanup();
      }
    });
    const forged = await inspect.add("work", false, { attempts: 1 });
    const job = await inspect.add("work", true, { attempts: 1 });
    await claimed;
    expect(await forged.getState()).toBe("failed");
    await q.pauseWorkers();
    release();
    await q.drainWorkers(Date.now() + 5000);
    await q.stopWorker("work", Date.now());
    expect(await job.getState()).toBe("delayed");
    if (!job.id) throw new Error("Missing BullMQ job id");
    expect((await inspect.getJob(job.id))?.attemptsMade).toBe(0);
    expect(cleanup).toHaveBeenCalledOnce();
  } finally {
    release();
    await inspect.close();
  }
});

it("hands back only the drained claim while a concurrent sibling commits exactly once", async () => {
  const { LocalLaneDrain } = await import("../../src/extensions/isolated/rpc-frame.js");
  const q = createQueue(box.url, "q-siblings", { runWorkers: true, admissionRetryMs: 500 });
  queues.push(q);
  const inspect = new Queue("cap.q-siblings.work", { connection: { url: box.url } });
  const releaseA = gate(),
    releaseB = gate();
  const effects = vi.fn(),
    cleanup = vi.fn();
  const entered = new Set<string>();
  try {
    q.define<string>(
      "work",
      async (id) => {
        entered.add(id);
        if (id === "A") {
          await releaseA.promise;
          effects(id);
          return;
        }
        try {
          await releaseB.promise;
          throw new LocalLaneDrain();
        } finally {
          cleanup();
        }
      },
      { concurrency: 2 },
    );
    const a = await inspect.add("work", "A", { attempts: 1 });
    const b = await inspect.add("work", "B", { attempts: 1 });
    await until(() => entered.size === 2);
    await q.pauseWorkers();
    releaseB.open();
    await vi.waitFor(
      async () => {
        expect(await b.getState()).toBe("delayed");
      },
      { timeout: 3000 },
    );
    if (!b.id) throw new Error("Missing B");
    expect((await inspect.getJob(b.id))?.attemptsMade).toBe(0);
    expect(await a.getState()).toBe("active");
    releaseA.open();
    await q.stopWorker("work", Date.now() + 5000);
    expect(await a.getState()).toBe("completed");
    const replacement = mk("q-siblings");
    replacement.define<string>("work", async (id) => {
      effects(id);
    });
    await vi.waitFor(async () => expect(await b.getState()).toBe("completed"), { timeout: 8000 });
    expect(effects.mock.calls).toEqual([["A"], ["B"]]);
    expect(cleanup).toHaveBeenCalledOnce();
  } finally {
    releaseA.open();
    releaseB.open();
    await inspect.close();
  }
});
