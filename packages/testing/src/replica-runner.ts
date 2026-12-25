import { EventEmitter } from "node:events";
import {
  closeKernelApp,
  createLogger,
  KERNEL_FIXTURE_TRUST,
  KERNEL_ISOLATION_TEST_SEAMS,
  KERNEL_KV_WRITE_FIXTURE,
  KernelConfigSchema,
  kernelAppPort,
  setUnscopedQueryCheck,
  startKernelApp,
  stopCronJobs,
} from "@capybara-hq/kernel";
import type { BootstrapManifest } from "@capybara-hq/plugin-sdk";
import { type ChannelFixture, channelFixtureOptions } from "./channel-fixture.js";
import { expectIsolated, isolationTestSeams } from "./isolation/kernel.js";
import {
  type IsolatedReplicaStart,
  isolatedReplicaConfig,
  type ReplicaOp,
  replicaOps,
} from "./isolation/replica-ops.js";
import { type SourceFixtureGrant, sourceFixtureOptions } from "./source-fixture-grant.js";
import { unscopedQueryReporter } from "./unscoped-query-report.js";

// The test file's unscoped-query guard covers this replica's kernel too (set before it starts).
const reporter = unscopedQueryReporter();
if (reporter) setUnscopedQueryCheck(reporter);

/** 由 dual-replica 通过 IPC 发来的启动配置（含密钥，所以不走 argv / env）。 */
interface RunnerConfig {
  kvWriteFixture?: string;
  dbUrl: string;
  redisUrl: string;
  masterKey: string;
  extensions: string[];
  /** The bootstrap step (see `DualReplicaOptions.bootstrap`). */
  bootstrap?: { dir?: string; extraManifest?: string };
  bootstrapManifest?: BootstrapManifest;
  /** Whether the kernel trusts the test fixtures (see `DualReplicaOptions.fixtureTrust`). */
  fixtureTrust?: boolean;
  channelFixture?: ChannelFixture;
  sourceFixtureGrant?: SourceFixtureGrant;
  resolveFrom: string;
  extensionConfig: Record<string, unknown>;
  roles: string[];
  /** 副本序号（"0" / "1"），设为 `http.replicaId`，响应头 `x-capybara-replica` 据此标明落点。 */
  replicaId: string;
  /** 调用方传入的额外配置，深合并在基础配置之上。 */
  overrides: Record<string, unknown>;
  /** Cron jobs to stop once started (see `DualReplicaOptions.stoppedCrons`). */
  stoppedCrons: string[];
  /**
   * The isolated replica of `startIsolatedDualReplica` (tests only): when set, the kernel starts
   * from `isolated.config` without fixture trust, with the isolation test seams rebuilt here from
   * their JSON description, and every archive must run isolated before the replica reports ready.
   * This IPC message is the only way in: the kernel reads no config, environment or argv for it.
   */
  isolated?: IsolatedReplicaStart;
}

type Incoming =
  | { type: "start"; config: RunnerConfig }
  | { type: "stop" }
  | {
      type: "request";
      id: number;
      op: ReplicaOp | "holdKv" | "waitKv" | "releaseKv";
      args: unknown[];
    };

/** The isolated replica's operations (`request` messages), once it started. */
let ops: ReturnType<typeof replicaOps> | undefined;

/**
 * The replica's signal source: the stop message (or the parent going away) raises SIGTERM on it, so
 * the kernel stops through the same shutdown path as `capybara start` — also while it is starting.
 */
const signals = new EventEmitter();

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 深合并：普通对象逐键递归，其余（含数组）由 `over` 整体替换。 */
function deepMerge(
  base: Record<string, unknown>,
  over: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = isPlainObject(b) && isPlainObject(v) ? deepMerge(b, v) : v;
  }
  return out;
}

/**
 * Starts an isolated replica: its config is the harness's (no auto-approval, no insecure
 * loopback, checked again here), no fixture trust, the seams rebuilt from JSON (validated against
 * the archives' plugin names), then every archive must run isolated.
 */
async function startIsolatedKernel(c: RunnerConfig, iso: IsolatedReplicaStart): Promise<void> {
  const config = KernelConfigSchema.parse(
    isolatedReplicaConfig(iso, c.replicaId, c.roles, c.bootstrapManifest, c.bootstrap),
  );
  const seams = isolationTestSeams(iso.seams, iso.plugins);
  const app = await startKernelApp(
    config,
    {
      env: {},
      resolveFrom: c.resolveFrom,
      logger: createLogger("error"),
      ...(c.bootstrap !== undefined && { bootstrap: c.bootstrap }),
      ...(c.bootstrapManifest !== undefined && { bootstrapManifest: c.bootstrapManifest }),
      ...(seams !== undefined && { [KERNEL_ISOLATION_TEST_SEAMS]: seams }),
    },
    { signals, exit: (code) => process.exit(code) },
  );
  try {
    for (const plugin of iso.plugins) await expectIsolated({ app }, plugin);
    // Observe the owner immediately before IPC readiness. Startup may already have listened.
    ops = replicaOps(app, iso.requiredStore);
  } catch (error) {
    await closeKernelApp(app).catch(() => {});
    throw error;
  }
  process.send?.({ type: "ready", port: kernelAppPort(app), stoppedCrons: [] });
}

/** 启动内核并回报实际监听端口。 */
async function startKernel(c: RunnerConfig): Promise<void> {
  if (c.isolated !== undefined) return startIsolatedKernel(c, c.isolated);
  const base = {
    // Allow loaded CI runners more than the 5 s production default to establish initial PG
    // connections against the shared test container (callers can still override via `overrides`).
    db: { url: c.dbUrl, poolMax: 3, connectTimeoutMs: 30_000 },
    redis: { url: c.redisUrl },
    masterKey: c.masterKey,
    // loopback only: the harness reaches its replicas on 127.0.0.1 (config overrides `http.host`)
    http: { port: 0, host: "127.0.0.1", replicaId: c.replicaId },
    roles: c.roles,
    extensions: c.extensions,
    extensionConfig: c.extensionConfig,
    // 测试默认自动批准插件权限（生产默认关闭）；调用方可经 config 覆盖为 false 验证待批准行为
    extensionPermissions: { autoApprove: true },
    // The official marketplace is on by default and on the internet: tests turn it on explicitly.
    marketplaces: { official: { enabled: false } },
    // Fake servers run on loopback: ctx.net may reach them
    net: { allowInsecureLoopback: true },
    log: { level: "error" },
  };
  if (c.fixtureTrust !== false) kvPlugin = c.kvWriteFixture;
  const config = KernelConfigSchema.parse(deepMerge(base, c.overrides));
  const app = await startKernelApp(
    config,
    {
      resolveFrom: c.resolveFrom,
      ...(c.fixtureTrust !== false && {
        [KERNEL_FIXTURE_TRUST]: true,
        ...(kvPlugin && { [KERNEL_KV_WRITE_FIXTURE]: beforeKvWrite }),
        ...(await sourceFixtureOptions(c.sourceFixtureGrant, c.extensions)),
        ...(await channelFixtureOptions(c.channelFixture, c.extensions)),
      }),
      ...(c.bootstrap !== undefined && { bootstrap: c.bootstrap }),
      ...(c.bootstrapManifest !== undefined && { bootstrapManifest: c.bootstrapManifest }),
    },
    { signals, exit: (code) => process.exit(code) },
  );
  // The test seam of `DualReplicaOptions.stoppedCrons`: the test runs these jobs itself.
  const stoppedCrons = stopCronJobs(app, c.stoppedCrons);
  process.send?.({ type: "ready", port: kernelAppPort(app), stoppedCrons });
}

let kvPlugin: string | undefined;
let sequence = 0;
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function gateFor(key: unknown) {
  return { id: ++sequence, key, entered: latch(), released: latch() };
}
let gate: ReturnType<typeof gateFor> | undefined;
function beforeKvWrite(plugin: string, key: string) {
  if (plugin !== kvPlugin || !gate || (gate.key !== null && gate.key !== key)) return;
  gate.entered.resolve();
  return gate.released.promise;
}

let exiting = false;

/** Stops the kernel, then exits; a stop stuck for 10 s exits with 1. */
function shutdown(): void {
  if (exiting) return;
  exiting = true;
  gate?.released.resolve();
  setTimeout(() => process.exit(1), 10_000).unref();
  // No kernel handlers yet (still building) or any more (the start failed): nothing to stop
  if (signals.listenerCount("SIGTERM") === 0) process.exit(0);
  else signals.emit("SIGTERM", "SIGTERM");
}

// 父进程（含被 SIGKILL）消失后 IPC 通道断开，副本自行退出，不留孤儿
process.on("disconnect", shutdown);

process.on("message", (msg: Incoming) => {
  if (msg.type === "start") {
    startKernel(msg.config).catch((e: unknown) => {
      // 只回报错误信息，绝不回显配置
      process.send?.({ type: "failed", error: e instanceof Error ? e.message : String(e) }, () =>
        process.exit(1),
      );
    });
  } else if (msg.type === "stop") {
    shutdown();
  } else if (msg.type === "request") {
    const reply = (
      body: { ok: true; value: unknown } | { ok: false; error: string; stack?: string | undefined },
    ) => process.send?.({ type: "response", id: msg.id, ...body });
    if (msg.op === "holdKv") {
      if (!kvPlugin || gate)
        return reply({ ok: false, error: "KV fixture unavailable or already held" });
      gate = gateFor(msg.args[0]);
      return reply({ ok: true, value: gate.id });
    }
    if (msg.op === "waitKv" || msg.op === "releaseKv") {
      if (!gate || gate.id !== msg.args[0]) return reply({ ok: false, error: "Inactive KV gate" });
      if (msg.op === "waitKv") {
        void gate.entered.promise.then(() => reply({ ok: true, value: null }));
        return;
      }
      gate.released.resolve();
      gate = undefined;
      return reply({ ok: true, value: null });
    }
    if (!ops) {
      reply({ ok: false, error: "this replica is not an isolated replica, or not started" });
      return;
    }
    ops.run(msg.op, msg.args).then(
      (value) => reply({ ok: true, value: value ?? null }),
      (e: unknown) =>
        reply(
          e instanceof Error
            ? // where the kernel threw: a sanitized message ("Isolated RPC call refused") has many sites
              { ok: false, error: e.message, stack: e.stack }
            : { ok: false, error: String(e) },
        ),
    );
  }
});
