import type { ExtensionContext, Logger } from "@capybara-hq/plugin-sdk";
import { DelayedError, type JobsOptions, Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { ExtensionDrainingError } from "../extensions/inflight.js";
import { LocalLaneDrain } from "../extensions/isolated/rpc-frame.js";
import { currentScope, type OrgScope } from "../infra/database/org-scope.js";
import { runJob } from "../infra/queue/run-job.js";
import { assertNamespace } from "./namespace.js";

/** 未注入 logger 时的兜底：输出到 stderr。 */
const consoleLog: Pick<Logger, "error"> = {
  error: (msg, fields) => console.error(`[queue] ${msg}`, fields ?? ""),
};

// Only the host writes this option. Job data and the public add options cannot select the scope.
type ExtensionJobOptions = JobsOptions & { capybaraScope?: OrgScope | null };

function assertNoColon(what: string, value: string): void {
  if (value.includes(":")) {
    throw new TypeError(`${what} must not contain ":" (BullMQ restriction); use "-" instead`);
  }
}

/** How long a job its permission refused waits before it is tried again (not an attempt). */
export const ADMISSION_RETRY_MS = 5_000;

/**
 * 创建 ctx.queue：BullMQ 队列名为 `cap.<namespace>.<name>`。namespace 经 assertNamespace 校验不含 `.`，
 * 故第一个 `.` 之后的 namespace 段边界唯一，不同插件拼出的队列名不可能相同（`-` 作分隔符时
 * `feishu` + `bot-sync` 与 `feishu-bot` + `sync` 会撞名）。BullMQ 只禁止 `:`，`.` 合法。
 * runWorkers 为 false 时 define 只登记不创建 Worker（本进程不含 worker 角色）。
 * 注意：jobId 去重只在任务仍被保留期间有效（removeOnComplete 1000 / removeOnFail 5000），
 * 任务被清理后同 jobId 可再次入队。close() 之后 add/define 抛错。
 */
export function createQueue(
  redisUrl: string,
  namespace: string,
  opts: {
    runWorkers: boolean;
    log?: Pick<Logger, "error">;
    /**
     * Starts a worker once this replica's start gate opened (the kernel's role parts start after
     * the bootstrap review gate): a replica that refuses to serve consumes no extension job.
     * Absent: the worker runs at once.
     */
    startWorker?: (run: () => void) => void;
    /**
     * Whether a job may run now (the extension's permission lease serves `permissions.queue`).
     * Refused, the job goes back to the delayed set for {@link ADMISSION_RETRY_MS} without
     * spending one of its attempts: a long grant outage never exhausts its retries.
     */
    admit?: () => boolean | Promise<boolean>;
    /** The wait after a refused admission (default {@link ADMISSION_RETRY_MS}; tests shorten it). */
    admissionRetryMs?: number;
  },
): ExtensionContext["queue"] & {
  hasDefined(name: string): boolean;
  dispatchEffect(name: string, data: unknown, jobId: string, delayMs?: number): Promise<void>;
  close(): Promise<void>;
  /** 停止取新任务（不等进行中的）：撤销插件实例的第一步。 */
  pauseWorkers(): Promise<void>;
  /** 等全部 worker 进行中的任务结束，最多等到 `deadline`（epoch 毫秒）；不关闭 worker。 */
  drainWorkers(deadline: number): Promise<"drained" | "timeout">;
  /**
   * 关闭一个队列的 worker：不再取新任务，等进行中的任务结束，最多等到 `deadline`（epoch 毫秒）；到点仍未结束的
   * 强制关闭——任务留在队列里（锁过期后按 stalled 交回等待），由新实例的 worker 接着处理（队列名不含版本）。
   * 不给 `deadline` 时一直等到进行中的任务结束（停机路径）。没有 worker（本进程不含 worker 角色）时什么都不做。
   */
  stopWorker(name: string, deadline?: number): Promise<void>;
} {
  assertNamespace(namespace);
  const log = opts.log ?? consoleLog;
  const connections: Redis[] = [];
  const queues = new Map<string, Queue>();
  const workers = new Map<string, Worker>();
  /** 每个 worker 进行中的任务数与「空了」的等待者（撤销时排空用）。 */
  const active = new Map<string, { n: number; idle: (() => void)[] }>();
  const handoffs = new Map<string, Promise<void>>();
  const defined = new Set<string>();
  let closed = false;
  const assertOpen = () => {
    if (closed) throw new Error("queue is closed");
  };

  // BullMQ 要求 Worker 的阻塞连接 maxRetriesPerRequest 为 null；Queue 复用同样的配置。
  const newConn = () => {
    const c = new Redis(redisUrl, { maxRetriesPerRequest: null });
    c.on("error", (err: Error) => log.error("queue redis connection error", { err }));
    connections.push(c);
    return c;
  };
  const queueName = (name: string) => `cap.${namespace}.${name}`;
  const getQueue = (name: string): Queue => {
    let q = queues.get(name);
    if (!q) {
      q = new Queue(queueName(name), { connection: newConn() });
      q.on("error", (err) => log.error("queue error", { queue: name, err }));
      queues.set(name, q);
    }
    return q;
  };

  const add: ExtensionContext["queue"]["add"] = async (name, data, o) => {
    assertOpen();
    assertNoColon("queue name", name);
    if (o?.jobId !== undefined) assertNoColon("jobId", o.jobId);
    const jobOptions: ExtensionJobOptions = {
      capybaraScope: currentScope() ?? null,
      ...(o?.jobId !== undefined && { jobId: o.jobId }),
      ...(o?.delayMs !== undefined && { delay: o.delayMs }),
      attempts: 3,
      backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: 1000,
      removeOnFail: 5000,
    };
    await getQueue(name).add(name, data, jobOptions);
  };

  return {
    hasDefined: (name) => !closed && defined.has(name),
    define(name, handler, o) {
      assertOpen();
      assertNoColon("queue name", name);
      if (defined.has(name)) throw new Error(`queue "${name}" already defined`);
      defined.add(name);
      if (!opts.runWorkers) return;
      const st = { n: 0, idle: [] as (() => void)[] };
      active.set(name, st);
      const worker = new Worker(
        queueName(name),
        // A job from an older producer has no recorded scope and runs unscoped.
        async (job, token) => {
          if (opts.admit && !(await opts.admit())) {
            // not an attempt: the job waits until the permission is confirmed again
            await job.moveToDelayed(
              Date.now() + (opts.admissionRetryMs ?? ADMISSION_RETRY_MS),
              token,
            );
            throw new DelayedError();
          }
          return runJob(
            queueName(name),
            job,
            async () => {
              st.n += 1;
              try {
                await handler(job.data);
              } catch (error) {
                // Close the owning worker before BullMQ can convert the rejection into a failed attempt.
                // Only local errors carry these prototypes, never an error decoded from a child.
                if (error instanceof LocalLaneDrain || error instanceof ExtensionDrainingError) {
                  let handoff = handoffs.get(name);
                  if (!handoff) {
                    workers.delete(name);
                    handoff = worker.close(true);
                    handoffs.set(name, handoff);
                  }
                  await handoff;
                }
                throw error;
              } finally {
                st.n -= 1;
                if (st.n === 0) for (const w of st.idle.splice(0)) w();
              }
            },
            { scope: (job.opts as ExtensionJobOptions).capybaraScope ?? null },
          );
        },
        // 撤销插件实例时到点仍未完成的任务被强制留在队列里（锁过期后按 stalled 交回），新实例再执行一次：
        // 任务是至少一次。stalled 次数放宽到 3，连续几次撤销 / 升级不至于把任务判为失败
        {
          connection: newConn(),
          concurrency: o?.concurrency ?? 1,
          maxStalledCount: 3,
          autorun: opts.startWorker === undefined,
        },
      );
      opts.startWorker?.(() => {
        if (!closed)
          void worker.run().catch((err) => log.error("queue worker error", { queue: name, err }));
      });
      worker.on("error", (err) => log.error("queue worker error", { queue: name, err }));
      worker.on("failed", (job, err) =>
        log.error("queue job failed", { queue: name, jobId: job?.id, err }),
      );
      workers.set(name, worker);
    },
    add,
    async dispatchEffect(name, data, jobId, delayMs) {
      if (!defined.has(name)) throw new Error("Extension effect queue is not registered");
      await add(name, data, { jobId, ...(delayMs === undefined ? {} : { delayMs }) });
    },
    async pauseWorkers() {
      await Promise.all([...workers.values()].map((w) => w.pause(true).catch(() => {})));
    },
    async drainWorkers(deadline) {
      const busy = [...active.values()].filter((st) => st.n > 0);
      if (busy.length === 0) return "drained";
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          Promise.all(busy.map((st) => new Promise<void>((resolve) => st.idle.push(resolve)))).then(
            () => "drained" as const,
          ),
          new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), Math.max(0, deadline - Date.now()));
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async stopWorker(name, deadline) {
      const w = workers.get(name);
      if (!w) return handoffs.get(name);
      workers.delete(name);
      const st = active.get(name);
      active.delete(name);
      if (deadline === undefined) {
        await w.close();
        return;
      }
      await w.pause(true).catch(() => {});
      if (st && st.n > 0) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          new Promise<void>((resolve) => st.idle.push(resolve)),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
          }),
        ]);
        clearTimeout(timer);
      }
      await (handoffs.get(name) ?? w.close(st !== undefined && st.n > 0));
    },
    async close() {
      closed = true;
      await Promise.all([...workers.values()].map((w) => w.close()));
      await Promise.all(handoffs.values());
      await Promise.all([...queues.values()].map((q) => q.close()));
      workers.clear();
      queues.clear();
      await Promise.all(connections.map((c) => c.quit().catch(() => c.disconnect())));
      connections.length = 0;
    },
  };
}
