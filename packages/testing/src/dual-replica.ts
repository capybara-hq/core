import { type ChildProcess, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { extname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { KernelConfigSchema } from "@capybara-hq/kernel";
import type { BootstrapManifest } from "@capybara-hq/plugin-sdk";
import { Redis } from "ioredis";
import type { ChannelFixture } from "./channel-fixture.js";
import {
  createFreshDatabase,
  sharedPgAdminUrl,
  startPostgresContainer,
  startTestRedis,
  type TestContainer,
} from "./containers.js";
import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  TEST_MASTER_KEY,
  testDbRolesEnv,
} from "./rls-test-db.js";
import type { SourceFixtureGrant } from "./source-fixture-grant.js";

/** Options of the dual-replica test harness. */
export interface DualReplicaOptions {
  /** Permit holdKvWrites for this plugin only, on fixture-trusting replicas. */
  kvWriteFixture?: string;
  /**
   * Extensions to load (absolute paths, file URLs, or package names resolved from `resolveFrom`).
   * A TypeScript entry (the plugin under test's `src/index.ts`, `fakeExtensionEntry(...)`) makes
   * the replicas run under tsx, which this package ships ({@link needsTypeScript}), also when
   * this package is installed from npm; nothing needs to be set in `NODE_OPTIONS`.
   */
  extensions: string[];
  /**
   * Where extensions named by package resolve from; default the caller's `process.cwd()` (the
   * `resolveFrom` of `createKernelApp`).
   */
  resolveFrom?: string;
  /** Explicit test transport pin, sent by IPC only. */
  channelFixture?: ChannelFixture;
  sourceFixtureGrant?: SourceFixtureGrant;
  /** Deployment config keyed by plugin name. */
  extensionConfig?: Record<string, unknown>;
  /**
   * The bootstrap step (package ecosystem spec §7): every replica's kernel gets `bootstrap: { dir }`
   * and `bootstrapManifest: manifest`, so the replicas run it at start (once across them, under the
   * advisory lock) before loading extensions, as `capybara start` does. `dir` is the optional
   * offline directory (its `*.tgz` files are matched to the entries by sha512); the other entries
   * are downloaded from `packages.npmRegistry` (set it in `config`, e.g. to a
   * `startFakeNpmRegistry`). Build both with the kernel tests' `bootstrapFixture` helper.
   * `extraManifest`: the path of an extra bootstrap manifest merged into `manifest`.
   */
  bootstrap?: { dir?: string; manifest: BootstrapManifest; extraManifest?: string };
  /**
   * Whether the replicas trust the test fixtures without the kernel's trust admission (default
   * true, so config-declared fixtures load in process). False runs the kernel's own admission, as
   * in a deployment: installed packages are admitted by their source, pin and grant (a bootstrap
   * pin's trust, for example); config-declared fixtures then need it too.
   */
  fixtureTrust?: boolean;
  /**
   * 复用已有的 PostgreSQL（管理员连接串，需能 CREATE DATABASE）。传入则只创建并在 stop() 时删除本 harness 的 `cap_*` 库。
   * Omitted: use the run-wide shared PostgreSQL of the vitest globalSetup (same per-harness database),
   * or, without one / with `CAPYBARA_TEST_NO_SHARED=1`, start a container and stop it in stop().
   */
  pgUrl?: string;
  /**
   * 复用已有的 Redis。省略则每个 harness 自己起一个容器（完全隔离）；
   * 传入时不做隔离，调用方须保证同一 Redis 不被多个同时存活的 harness 共用。
   */
  redisUrl?: string;
  /**
   * 额外的内核配置，深合并进副本配置（如 `{ auth: { cookieSecure: false, setupToken: "…" } }`）。
   * 与 harness 自身设定的键冲突时以这里为准（数组整体替换）。经 IPC 传给副本，不进 argv / env。
   * harness 默认开启 `extensionPermissions.autoApprove`（插件权限自动批准），传 `false` 可关闭。
   */
  config?: Record<string, unknown>;
  /**
   * Kernel roles per replica (`[replica 0, replica 1]`), e.g. `[["api", "worker"], ["gateway"]]`.
   * Defaults to all roles (`api`, `worker`, `gateway`) on both. `request()` only goes to replicas
   * with the `api` role; use `requestTo(index, …)` to reach a specific replica.
   */
  roles?: [string[], string[]];
  /**
   * Runs against the harness's fresh database before the replicas start (it is not migrated yet:
   * run the kernel migrations first when seeding tables), for state the replicas must find at
   * their start.
   */
  beforeStart?: (dbUrl: string) => Promise<void>;
  /**
   * Test seam: the cron jobs (by their `@LockedCron` / `@Cron` name) each replica stops right after
   * it starts, for tests that run the job themselves (in process, the same as
   * `app.get(SchedulerRegistry).getCronJob(name).stop()`). A replica without the job (no
   * `worker` role) skips it; a name that no base replica has fails the start. Each replica's handle
   * lists what it stopped in `stoppedCrons`.
   */
  stoppedCrons?: string[];
}

/** 一个副本（独立子进程）的句柄。 */
export interface ReplicaHandle {
  /** Replica index (0 and 1 for the two base replicas). */
  index: number;
  /** Kernel roles this replica runs. */
  roles: string[];
  /** 该副本实际监听的 HTTP 端口（127.0.0.1）。 */
  port: number;
  /** 该副本子进程 pid。 */
  pid: number;
  /** The cron jobs of `DualReplicaOptions.stoppedCrons` this replica stopped (it had them). */
  stoppedCrons: string[];
}

/**
 * Options of one replica added with `Harness.startExtraReplica`. `bootstrap` replaces the
 * harness's bootstrap step for this replica (another kernel's manifest, as in a rolling upgrade);
 * `bootstrapManifest` gives it only a manifest, without running the step (a kernel whose
 * bootstrap already ran elsewhere). Omitted: the harness's own.
 */
export interface ExtraReplicaOptions {
  bootstrap?: DualReplicaOptions["bootstrap"];
  bootstrapManifest?: BootstrapManifest;
}

/** A replica added with `Harness.startExtraReplica`; `kill()` SIGKILLs it like `Harness.kill(index)`. */
export interface ExtraReplicaHandle extends ReplicaHandle {
  kill(): Promise<void>;
}

/** 副本在响应头里标明自己的序号（runner 把 `http.replicaId` 设为 `"0"` / `"1"`）。 */
export const REPLICA_HEADER = "x-capybara-replica";

/**
 * Reads the `x-capybara-replica` response header to get the index of the replica that handled the
 * request; undefined when the response did not come from a harness replica (no header, or not a
 * non-negative integer). Use it to confirm where a direct `fetch` to a replica port (e.g. SSE) landed.
 */
export function replicaOf(res: Response): number | undefined {
  const v = res.headers.get(REPLICA_HEADER);
  return v !== null && /^(0|[1-9][0-9]*)$/.test(v) ? Number(v) : undefined;
}

/** `Harness.request` 的返回值：普通 `Response` 加上处理它的副本序号（取自 `x-capybara-replica` 响应头）。 */
export type ReplicaResponse = Response & { readonly replica: number };

/** Two kernel replicas in separate processes, plus a round-robin request entry over the api replicas. */
export interface Harness {
  /** Arm one replica's gate. Wait for a matching write or release all held writes. */
  holdKvWrites(
    index: number,
    key?: string,
  ): Promise<{ wait(): Promise<void>; release(): Promise<void> }>;
  /**
   * Round-robin over the replicas that run the `api` role. With the default roles this strictly
   * alternates: calls 1, 3, 5… go to replica 0 and calls 2, 4, 6… to replica 1.
   * The result's `replica` comes from the `x-capybara-replica` response header; throws when the
   * header is missing or does not match the target, or when no replica runs the `api` role.
   */
  request(path: string, init?: RequestInit): Promise<ReplicaResponse>;
  /**
   * Sends the request to replica `index`, whatever its roles (a replica without `api` only serves
   * health endpoints and, with `gateway`, plugin routes). Same header check as `request()`.
   */
  requestTo(index: number, path: string, init?: RequestInit): Promise<ReplicaResponse>;
  replicas: [ReplicaHandle, ReplicaHandle];
  /**
   * Starts one more replica with the given roles on the same PG / Redis / masterKey and resolves
   * once it is ready. It gets the next index (2, 3, …): `requestTo(index)` and `kill(index)` reach
   * it, an `api` replica joins the `request()` rotation, and `stop()` stops it too.
   */
  startExtraReplica(roles: string[], options?: ExtraReplicaOptions): Promise<ExtraReplicaHandle>;
  /** 本 harness 独占数据库的连接串，测试可直接连上去查表。 */
  dbUrl: string;
  /**
   * The `CAPYBARA_DB__*` variables a spawned `capybara` command needs besides `CAPYBARA_DB__URL`
   * = `dbUrl`: the prepared database's provisioner URL.
   */
  dbEnv: Record<string, string>;
  /** The Redis the replicas share (tests may read kernel keys from it). */
  redisUrl: string;
  /**
   * 模拟副本硬崩溃：对该副本子进程发 SIGKILL 并等它退出（不走优雅停机）。之后发往它的请求直接抛错；
   * 另一个副本照常工作。已退出时是空操作。
   */
  kill(index: number): Promise<void>;
  /**
   * Stops replica `index` gracefully, through the kernel's own shutdown (as `stop()` does for all of
   * them), and waits for it to exit; the other replicas keep working. A stop stuck for 10 s ends
   * with the replica's own forced exit (code 1), and the harness SIGKILLs it after 15 s. Like after
   * `kill`, `request()` keeps rotating to the stopped replica and requests to it throw. A no-op
   * when it already exited.
   */
  stopReplica(index: number): Promise<void>;
  /**
   * 停两个副本（15s 后 SIGKILL）、删临时库、关自有容器；幂等。Before the replicas stop it asserts
   * that they left no queued run without its job (neither in the outbox nor in BullMQ: the "queue
   * lost jobs" canary of the kernel's run-orphan-check, transactional outbox spec §11); after the
   * cleanup it rejects naming such runs, or with the check's own error. A database or Redis it
   * cannot reach skips the check.
   */
  stop(): Promise<void>;
}

/** Default roles of every replica. */
const ALL_ROLES = ["api", "worker", "gateway"];
const STOP_TIMEOUT_MS = 15_000;
const START_TIMEOUT_MS = 60_000;
const STDERR_TAIL = 4000;

/**
 * The queued runs of the harness's database whose job is neither in the outbox nor in BullMQ (the
 * kernel's `queuedRunsWithoutJob`; a BullMQ job is the hash `bull:<queue>:<jobId>`). Null only when
 * the database or Redis cannot be reached (a test that stopped them: the check is skipped); any
 * other error is thrown.
 */
async function queuedOrphansOf(dbUrl: string, redisUrl: string): Promise<string[] | null> {
  // loaded here, not at the top: a process that only spawns replicas (or is killed) never needs
  // the kernel in its own module graph
  const { createDb, kernelDb, queuedRunsWithoutJob } = await import("@capybara-hq/kernel");
  const { sql } = await import("kysely");
  const raw = createDb(dbUrl, 1, () => {}, { connectTimeoutMs: 30_000 });
  const redis = new Redis(redisUrl, {
    lazyConnect: true,
    connectTimeout: 5000,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  });
  redis.on("error", () => {});
  try {
    try {
      await redis.connect();
      await sql`SELECT 1`.execute(raw);
    } catch {
      return null;
    }
    const found = await queuedRunsWithoutJob(
      kernelDb(raw),
      async (queue, jobId) => (await redis.exists(`bull:${queue}:${jobId}`)) === 1,
      { minAgeMs: 0 },
    );
    return found.map((c) => `${c.runId} (conversation ${c.conversationId}, job ${c.jobId})`);
  } finally {
    redis.disconnect();
    await raw.destroy().catch(() => {});
  }
}

/** A replica child process, the tail of its output and how it exited. */
export interface Runner {
  child: ChildProcess;
  output: () => string;
  exited: Promise<void>;
  /** 子进程已退出时的描述（含退出码/信号），否则 undefined。 */
  crashed: string | undefined;
}

/** runner 与本文件同目录；源码下是 .ts，编译后是 .js。 */
const runnerPath = fileURLToPath(
  new URL(`./replica-runner${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);

/** The script that reads the extensions' names (see {@link extensionNamesOf}), beside the runner. */
const namesPath = fileURLToPath(
  new URL(`./extension-names${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);

/**
 * tsx's ESM loader, resolved from this package (tsx is one of its dependencies), as a URL for
 * `--import`. Absolute, so it never depends on what the replica's cwd or the caller's repository
 * has installed.
 */
export const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

/** An extension entry that is a TypeScript file (a path or a file URL), as opposed to a package. */
const TS_ENTRY = /\.[cm]?tsx?$/i;

/**
 * Whether a replica needs a TypeScript loader for `extensions`: true when one is a TypeScript file,
 * such as the plugin under test by path (`plugins/<name>/src/index.ts`, whose imports say `./x.js`)
 * or a fake extension of this package (`fakeExtensionEntry`). Plain Node strips types, but does
 * not map `./x.js` to `./x.ts` and refuses to strip types under `node_modules`, where this package
 * and its fakes live once installed from npm.
 */
export function needsTypeScript(extensions: readonly string[]): boolean {
  return extensions.some((e) => TS_ENTRY.test(e));
}

/**
 * The replica's node arguments. A `.ts` runner (this repository, source) always runs under tsx
 * with the source export condition. A compiled `.js` runner (installed from npm) gets tsx only when
 * `typescript` is set ({@link needsTypeScript}): extensions loaded as packed plugins or by package
 * name then run in plain Node, as in production, so a packaging bug is not hidden by the loader.
 */
export function runnerArgv(runnerPath: string, typescript = false): string[] {
  if (runnerPath.endsWith(".ts")) {
    return ["--import", TSX_LOADER, "--conditions=@capybara-hq/source", runnerPath];
  }
  return typescript ? ["--import", TSX_LOADER, runnerPath] : [runnerPath];
}

/** 仓库根的 tsconfig.base.json（仅 monorepo 源码态存在）。 */
const REPO_TSCONFIG = fileURLToPath(new URL("../../../tsconfig.base.json", import.meta.url));

/**
 * 子进程的环境变量。`.ts` 的 runner 额外设置 `TSX_TSCONFIG_PATH` 指向仓库的 tsconfig.base.json：
 * tsx 只认子进程 cwd 下（且 include 覆盖到的）tsconfig，否则内核源码丢掉 experimentalDecorators，
 * Nest 装饰器无法编译。编译后的 `.js` runner 不经 tsx，环境原样传入。
 */
export function runnerEnv(
  runnerPath: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return runnerPath.endsWith(".ts") ? { ...env, TSX_TSCONFIG_PATH: REPO_TSCONFIG } : env;
}

/**
 * The names of `extensions`, read in a child process with the replicas' node arguments, so a
 * TypeScript entry installed under `node_modules` is read as the replica will import it. An entry
 * that cannot be imported yields no names: the replica's start then fails with that error in its
 * output tail.
 */
export async function extensionNamesOf(
  extensions: string[],
  resolveFrom: string,
): Promise<string[]> {
  const child = spawn(
    process.execPath,
    [
      ...runnerArgv(namesPath, needsTypeScript(extensions)),
      JSON.stringify({ extensions, resolveFrom }),
    ],
    {
      stdio: ["ignore", "pipe", "ignore"],
      env: runnerEnv(namesPath),
      cwd: fileURLToPath(new URL("..", import.meta.url)),
    },
  );
  let out = "";
  child.stdout?.on("data", (b: Buffer) => {
    out += b.toString();
  });
  const code = await new Promise<number | null>((done) => child.once("exit", done));
  return code === 0 ? (JSON.parse(out) as string[]) : [];
}

/**
 * Starts a replica child process and waits until it reports ready over IPC. On failure it throws
 * with the tail of the output (never the config).
 */
export async function startReplica(
  config: Record<string, unknown>,
  index: number,
  typescript: boolean,
): Promise<{ runner: Runner; port: number; stoppedCrons: string[] }> {
  const child = spawn(process.execPath, runnerArgv(runnerPath, typescript), {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: runnerEnv(runnerPath),
    cwd: fileURLToPath(new URL("..", import.meta.url)),
  });
  let tail = "";
  const onData = (b: Buffer) => {
    tail = (tail + b.toString()).slice(-STDERR_TAIL);
  };
  child.stderr?.on("data", onData);
  child.stdout?.on("data", onData);
  const runner: Runner = {
    child,
    output: () => tail,
    exited: Promise.resolve(),
    crashed: undefined,
  };
  runner.exited = new Promise<void>((resolve) =>
    child.once("exit", (code, signal) => {
      runner.crashed = `exited with ${signal ? `signal ${signal}` : `code ${code}`}`;
      resolve();
    }),
  );
  const exited = runner.exited;

  let stoppedCrons: string[] = [];
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => fail("startup timed out"), START_TIMEOUT_MS);
    const fail = (why: string) => {
      clearTimeout(timer);
      reject(new Error(`replica failed to start (index ${index}): ${why}\n${tail}`));
    };
    child.on(
      "message",
      (m: { type: string; port?: number; error?: string; stoppedCrons?: string[] }) => {
        if (m.type === "ready" && typeof m.port === "number") {
          clearTimeout(timer);
          stoppedCrons = m.stoppedCrons ?? [];
          resolve(m.port);
        } else if (m.type === "failed") fail(m.error ?? "unknown");
      },
    );
    child.once("exit", (code) => fail(`runner exited with code ${code}`));
    child.once("error", (e) => fail(e.message));
    child.send({ type: "start", config: { ...config, replicaId: String(index) } });
  }).catch(async (e) => {
    child.kill("SIGKILL");
    await exited;
    throw e;
  });
  return { runner, port, stoppedCrons };
}

let nextRequest = 0;

/**
 * Sends an operation to a replica child over IPC and resolves with its answer (the isolated
 * replica's `request` messages); rejects when the child answers an error, exits, or does not answer
 * within `timeoutMs`.
 */
export function requestReplica(
  runner: Runner,
  op: string,
  args: unknown[],
  timeoutMs = 30_000,
): Promise<unknown> {
  const { child } = runner;
  if (runner.crashed !== undefined || !child.connected) {
    return Promise.reject(new Error(`the replica ${runner.crashed ?? "is disconnected"}`));
  }
  const id = ++nextRequest;
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
    };
    const onMessage = (m: {
      type?: string;
      id?: number;
      ok?: boolean;
      value?: unknown;
      error?: string;
      stack?: string;
    }) => {
      if (m.type !== "response" || m.id !== id) return;
      done();
      if (m.ok) resolve(m.value);
      else {
        const frames = m.stack
          ?.split("\n")
          .filter((line) => /^\s+at /.test(line))
          .join("\n");
        reject(
          new Error(
            m.error ?? "the replica failed the request",
            frames ? { cause: `thrown in the replica during ${op}:\n${frames}` } : undefined,
          ),
        );
      }
    };
    const onExit = () => {
      done();
      reject(new Error(`the replica exited during ${op}`));
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error(`the replica did not answer ${op} within ${timeoutMs} ms`));
    }, timeoutMs);
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.send({ type: "request", id, op, args });
  });
}

/**
 * 启动两个共享同一套 PG / Redis、同一 masterKey 的内核副本，**每个副本一个独立子进程**，
 * 模块缓存、进程内状态完全隔离，贴近生产多副本。请求经真实 HTTP 交替发往含 api 角色的副本。
 * 两个副本都就绪后才 resolve；用来暴露「只在多副本下才出现」的进程内状态缺陷。
 */
export async function createDualReplicaHarness(opts: DualReplicaOptions): Promise<Harness> {
  const owned: TestContainer[] = [];
  const runners: Runner[] = [];
  let dropDb: (() => Promise<void>) | undefined;
  let stopPromise: Promise<void> | undefined;
  /** Set once both replicas started: `stop()` then checks for queued runs without a job. */
  let checkOrphans: (() => Promise<string[] | null>) | undefined;

  const stopRunner = async (r: Runner) => {
    if (r.child.exitCode !== null || r.child.signalCode !== null) return;
    if (r.child.connected) r.child.send({ type: "stop" });
    let timer: NodeJS.Timeout | undefined;
    const killed = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        r.child.kill("SIGKILL");
        resolve();
      }, STOP_TIMEOUT_MS);
    });
    await Promise.race([r.exited, killed]);
    clearTimeout(timer);
    await r.exited;
  };

  const stop = (): Promise<void> => {
    stopPromise ??= (async () => {
      const checked = await checkOrphans?.().then(
        (orphans) => ({ orphans }),
        (error: unknown) => ({ error }),
      );
      await Promise.allSettled(runners.map(stopRunner));
      await Promise.allSettled([dropDb?.()]);
      await Promise.allSettled(owned.map((c) => c.stop()));
      if (checked && "error" in checked) throw checked.error;
      const orphans = checked?.orphans ?? null;
      if (orphans !== null && orphans.length > 0) {
        throw new Error(
          `the replicas left ${orphans.length} queued run(s) without a job (neither owed by the ` +
            `outbox nor in BullMQ; the run-orphan-check would report "the queue lost jobs"): ` +
            orphans.join(", "),
        );
      }
    })();
    return stopPromise;
  };

  try {
    // Without `pgUrl`: the run-wide shared PostgreSQL when the vitest globalSetup started one,
    // else a container of our own. Either way the replicas get a fresh database created below.
    let pgUrl = opts.pgUrl ?? sharedPgAdminUrl();
    if (pgUrl === undefined) {
      const c = await startPostgresContainer();
      owned.push(c);
      pgUrl = c.url;
    }
    let redisUrl = opts.redisUrl;
    if (redisUrl === undefined) {
      const c = await startTestRedis();
      owned.push(c);
      redisUrl = c.url;
    }
    const db = await createFreshDatabase(pgUrl);
    dropDb = db.drop;
    await opts.beforeStart?.(db.url);
    const overrides = opts.config ?? {};
    const fixtureDb = typeof overrides.db === "object" ? overrides.db : undefined;
    if (opts.extensions.length > 0) {
      await registerTestExtensionNames(
        await extensionNamesOf(opts.extensions, resolve(opts.resolveFrom ?? process.cwd())),
      );
    }
    // The replicas unseal the prepared database's extension logins with its sealing key.
    const masterKey = TEST_MASTER_KEY;
    const replicaDb = await prepareRlsTestDb(
      KernelConfigSchema.shape.db.parse({
        url: db.url,
        poolMax: 3,
        connectTimeoutMs: 30_000,
        ...fixtureDb,
      }),
      undefined,
      { masterKey },
    );
    const bootstrapConfig = (b: DualReplicaOptions["bootstrap"]) =>
      b === undefined
        ? {}
        : {
            bootstrap: {
              ...(b.dir !== undefined && { dir: resolve(b.dir) }),
              ...(b.extraManifest !== undefined && { extraManifest: resolve(b.extraManifest) }),
            },
            bootstrapManifest: b.manifest,
          };
    const config = {
      dbUrl: replicaDb.url,
      redisUrl,
      masterKey,
      extensions: opts.extensions,
      kvWriteFixture: opts.kvWriteFixture,
      ...bootstrapConfig(opts.bootstrap),
      ...(opts.fixtureTrust === false && { fixtureTrust: false }),
      // 副本进程的 cwd 不是调用方的 cwd，相对路径必须先按调用方 cwd 绝对化再经 IPC 传过去
      resolveFrom: resolve(opts.resolveFrom ?? process.cwd()),
      extensionConfig: opts.extensionConfig ?? {},
      ...(opts.sourceFixtureGrant && { sourceFixtureGrant: opts.sourceFixtureGrant }),
      ...(opts.channelFixture && { channelFixture: opts.channelFixture }),
      overrides: { ...overrides, db: replicaDb },
      stoppedCrons: opts.stoppedCrons ?? [],
    };
    const roles: [string[], string[]] = opts.roles ?? [ALL_ROLES, ALL_ROLES];
    const typescript = needsTypeScript(opts.extensions);

    const started = await Promise.allSettled(
      roles.map((r, i) => startReplica({ ...config, roles: [...r] }, i, typescript)),
    );
    for (const s of started) if (s.status === "fulfilled") runners.push(s.value.runner);
    const failed = started.find((s) => s.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
    const [a, b] = started.map(
      (s) => (s as PromiseFulfilledResult<Awaited<ReturnType<typeof startReplica>>>).value,
    ) as [Awaited<ReturnType<typeof startReplica>>, Awaited<ReturnType<typeof startReplica>>];
    const replicas: [ReplicaHandle, ReplicaHandle] = [
      {
        index: 0,
        roles: [...roles[0]],
        port: a.port,
        pid: a.runner.child.pid as number,
        stoppedCrons: a.stoppedCrons,
      },
      {
        index: 1,
        roles: [...roles[1]],
        port: b.port,
        pid: b.runner.child.pid as number,
        stoppedCrons: b.stoppedCrons,
      },
    ];
    const unknown = (opts.stoppedCrons ?? []).filter(
      (name) => !a.stoppedCrons.includes(name) && !b.stoppedCrons.includes(name),
    );
    if (unknown.length > 0) {
      throw new Error(`stoppedCrons names no cron job of either replica: ${unknown.join(", ")}`);
    }
    // Index-aligned with `replicas`; extra replicas append to both.
    const handles: ReplicaHandle[] = [...replicas];
    const replicaRunners: Runner[] = [a.runner, b.runner];
    const runnerAt = (index: number): { handle: ReplicaHandle; runner: Runner } => {
      const handle = handles[index];
      const runner = replicaRunners[index];
      if (handle === undefined || runner === undefined) throw new Error(`no replica ${index}`);
      return { handle, runner };
    };
    const send = async (index: number, path: string, init?: RequestInit) => {
      const { handle: r, runner } = runnerAt(index);
      if (runner.crashed !== undefined) {
        throw new Error(`replica ${index} (pid ${r.pid}) ${runner.crashed}\n${runner.output()}`);
      }
      const res = await fetch(`http://127.0.0.1:${r.port}${path}`, init);
      const replica = replicaOf(res);
      if (replica !== index) {
        await res.body?.cancel();
        throw new Error(
          `response from port ${r.port} has ${REPLICA_HEADER}=${replica}, want ${index}`,
        );
      }
      return Object.assign(res, { replica }) as ReplicaResponse;
    };
    let calls = 0;
    let extraChain: Promise<void> = Promise.resolve();
    checkOrphans = () => queuedOrphansOf(db.url, redisUrl as string);
    const kill = async (index: number) => {
      const { runner: r } = runnerAt(index);
      if (r.child.exitCode === null && r.child.signalCode === null) r.child.kill("SIGKILL");
      await r.exited;
    };
    return {
      replicas,
      async holdKvWrites(index, key) {
        const { runner } = runnerAt(index);
        const id = await requestReplica(runner, "holdKv", [key ?? null]);
        return {
          async wait() {
            await requestReplica(runner, "waitKv", [id]);
          },
          async release() {
            await requestReplica(runner, "releaseKv", [id]);
          },
        };
      },
      dbUrl: db.url,
      dbEnv: testDbRolesEnv(db.url),
      redisUrl,
      stop,
      kill,
      stopReplica: (index) => stopRunner(runnerAt(index).runner),
      startExtraReplica(extraRoles, extra) {
        // Extra starts run one at a time: the index is the next free slot when the start begins,
        // and a failed start appends nothing, so there are never holes in the replica indexes
        const p = extraChain.then(async (): Promise<ExtraReplicaHandle> => {
          if (stopPromise) throw new Error("harness is stopped");
          const index = handles.length;
          // another bootstrap setting replaces the harness's for this replica alone
          const {
            bootstrap: _b,
            bootstrapManifest: _m,
            ...shared
          } = config as typeof config & {
            bootstrap?: unknown;
            bootstrapManifest?: unknown;
          };
          let own: Omit<Parameters<typeof startReplica>[0], "roles"> = config;
          if (extra?.bootstrap !== undefined) {
            own = { ...shared, ...bootstrapConfig(extra.bootstrap) };
          } else if (extra?.bootstrapManifest !== undefined) {
            own = { ...shared, bootstrapManifest: extra.bootstrapManifest };
          }
          const started = await startReplica({ ...own, roles: [...extraRoles] }, index, typescript);
          runners.push(started.runner);
          // A stop() that began while this replica was starting must not leave it running
          if (stopPromise) {
            await stopRunner(started.runner);
            throw new Error("harness is stopped");
          }
          const handle: ReplicaHandle = {
            index,
            roles: [...extraRoles],
            port: started.port,
            pid: started.runner.child.pid as number,
            stoppedCrons: started.stoppedCrons,
          };
          handles.push(handle);
          replicaRunners.push(started.runner);
          return { ...handle, kill: () => kill(index) };
        });
        extraChain = p.then(
          () => {},
          () => {},
        );
        return p;
      },
      async request(path, init) {
        const api = handles.filter((h) => h.roles.includes("api"));
        if (api.length === 0) throw new Error("no replica runs the api role");
        const target = api[calls++ % api.length] as ReplicaHandle;
        return send(target.index, path, init);
      },
      requestTo: send,
    };
  } catch (e) {
    await stop();
    throw e;
  }
}
