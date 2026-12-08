import { type ChildProcess, spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GenericContainer, type StartedTestContainer, TestContainers, Wait } from "testcontainers";
import { startPostgresContainer, startRedisContainer, type TestContainer } from "../containers.js";
import { TSX_LOADER } from "../dual-replica.js";
import { packFixture } from "../fixtures.js";
import type { IsolationProfile } from "./environment.js";
import { LoadProcessGroup, type LoadWorker } from "./process-group.js";

/** The fixture plugins of the three workloads (`fixtures/extensions/isolation-load-*`). */
export const WORKLOADS = {
  model: { plugin: "isolation-load-model", tool: "stream" },
  channel: { plugin: "isolation-load-channel", tool: "relay" },
  connector: { plugin: "isolation-load-connector", tool: "lookup" },
} as const;

export type Workload = keyof typeof WORKLOADS;
export const FIXTURE_NAMES = Object.values(WORKLOADS).map((w) => w.plugin);

export interface IsolationStack {
  engineSocket: string;
  guardPid?: number;
  image: string;
  /** The HAProxy origin in front of the guard, as production uses it. */
  engineUrl: string;
  /** The guard's `stage`: the kernel's `extensionHost.isolation.socketDir`. */
  socketDir: string;
  /** The upstream PostgreSQL Unix socket the per-lane gates connect to. */
  postgresSocket: string;
  /** Packed fixture archives, the config entries of the isolated arm. */
  archives: string[];
}

export interface Infra {
  pgAdminUrl: string;
  redisUrl: string;
  model: { url: string };
  channel: { url: string };
  mcp: { url: string };
  processes: LoadProcessGroup;
  upstream: LoadWorker<{ role: "upstream" }>;
  heavyUpstream?: LoadWorker<{ role: "heavy-upstream" }>;
  diagnostics?: true;
  isolation?: IsolationStack;
  stop(): Promise<void>;
}

const HAPROXY_IMAGE =
  "haproxy:3.2-alpine@sha256:254e6370f01cd654e0744edf607c67f33777c1b6a9dc0d4b28bcba7171460122";
// The harness runs from a core checkout: it uses the repository's HAProxy policy and guard entry.
const HAPROXY_CONFIG = fileURLToPath(
  new URL("../../../../docker/extension-engine-proxy/haproxy.cfg", import.meta.url),
);
const GUARD_MAIN = fileURLToPath(
  new URL("../../../kernel/src/extensions/isolated/engine-proxy-main.ts", import.meta.url),
);
// tsx reads only a tsconfig under the child's cwd; without the repository's the kernel sources it
// imports lose experimentalDecorators (as in dual-replica.ts).
const REPO_TSCONFIG = fileURLToPath(new URL("../../../../tsconfig.base.json", import.meta.url));
/** The guard's fixed listening port (`engine-proxy-main.ts`). */
export const GUARD_PORT = 2376;

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/**
 * Runs the real guard entry point as its own process, as production does, so its work does not
 * share the measured replicas' event loop. Resolves once it listens.
 */
async function startGuard(profile: IsolationProfile): Promise<ChildProcess> {
  if (await portOpen(GUARD_PORT)) {
    throw new Error(`Port ${GUARD_PORT} is taken: the extension Engine guard listens on it`);
  }
  const gid = (await lstat(profile.engineSocket)).gid;
  const child = spawn(
    process.execPath,
    ["--conditions=@capybara-hq/source", "--import", TSX_LOADER, GUARD_MAIN],
    {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        TSX_TSCONFIG_PATH: REPO_TSCONFIG,
        EXTENSION_ENGINE_SOCKET: profile.engineSocket,
        EXTENSION_ENGINE_SOCKET_GID: String(gid),
        EXTENSION_RUNTIME_IMAGE_ID: profile.image,
        EXTENSION_ENGINE_STATE_DIRECTORY: profile.stateDirectory,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-4_000);
  });
  const exited = new Promise<never>((_, reject) => {
    child.once("exit", (code, signal) =>
      reject(new Error(`The Engine guard exited (${code ?? signal}): ${stderr.trim()}`)),
    );
  });
  exited.catch(() => {});
  const deadline = Date.now() + 30_000;
  for (;;) {
    const open = await Promise.race([portOpen(GUARD_PORT), exited]);
    if (open) return child;
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`The Engine guard did not listen within 30 s: ${stderr.trim()}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Starts what both arms share: PostgreSQL (with its Unix socket on the host when isolation runs),
 * Valkey and the three fake third-party servers; with an isolation profile also the Engine guard
 * (in process, on the dedicated Engine), HAProxy in front of it and the packed fixtures.
 */
export async function startInfra(opts: {
  workDir: string;
  isolation?: IsolationProfile | undefined;
  splitHeavyUpstream?: boolean | undefined;
  diagnostics?: boolean | undefined;
}): Promise<Infra> {
  const processes = new LoadProcessGroup();
  const stops: (() => Promise<unknown>)[] = [];
  const stop = async () => {
    await processes.close();
    for (const fn of stops.reverse()) await fn().catch(() => {});
  };
  try {
    let socketDir: string | undefined;
    if (opts.isolation) {
      // Short path: Unix socket paths are limited to about 100 bytes.
      socketDir = await mkdtemp("/tmp/cil-pg-");
      await chmod(socketDir, 0o777);
    }
    const [pg, redis] = await Promise.allSettled([
      startPostgresContainer({ tuned: true, ...(socketDir !== undefined && { socketDir }) }).then(
        (box) => {
          stops.push(() => box.stop());
          return box;
        },
      ),
      startRedisContainer().then((box) => {
        stops.push(() => box.stop());
        return box;
      }),
    ]);
    if (pg.status === "rejected") throw pg.reason;
    if (redis.status === "rejected") throw redis.reason;
    const diagnosticOptions = opts.diagnostics ? { diagnostics: true as const } : {};
    const upstream = await processes.start("upstream", opts.workDir, {
      role: "upstream",
      ...diagnosticOptions,
    });
    const heavyUpstream = opts.splitHeavyUpstream
      ? await processes.start("heavy-upstream", opts.workDir, {
          role: "heavy-upstream",
          ...diagnosticOptions,
        })
      : undefined;
    const { model, channel, mcp } = upstream.ready;

    let isolation: IsolationStack | undefined;
    if (opts.isolation && socketDir) {
      isolation = await startIsolation(opts.isolation, socketDir, opts.workDir, stops);
    }
    return {
      pgAdminUrl: pg.value.url,
      redisUrl: redis.value.url,
      model: { url: model },
      channel: { url: channel },
      mcp: { url: mcp },
      upstream,
      ...diagnosticOptions,
      ...(heavyUpstream && { heavyUpstream }),
      processes,
      ...(isolation && { isolation }),
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function startIsolation(
  profile: IsolationProfile,
  postgresSocketDir: string,
  workDir: string,
  stops: (() => Promise<unknown>)[],
): Promise<IsolationStack> {
  const guard = await startGuard(profile);
  stops.push(async () => {
    if (guard.exitCode !== null || guard.signalCode !== null) return;
    const gone = new Promise((resolve) => guard.once("exit", resolve));
    guard.kill("SIGTERM");
    await gone;
  });
  const port = GUARD_PORT;
  await TestContainers.exposeHostPorts(port);
  const proxy: StartedTestContainer = await new GenericContainer(HAPROXY_IMAGE)
    .withCopyFilesToContainer([
      { source: HAPROXY_CONFIG, target: "/usr/local/etc/haproxy/haproxy.cfg" },
    ])
    .withEnvironment({ EXTENSION_ENGINE_GUARD: `host.testcontainers.internal:${port}` })
    .withUser("99:99")
    .withExposedPorts(2375)
    .withWaitStrategy(Wait.forListeningPorts())
    .start();
  stops.push(() => proxy.stop());
  const archivesDir = join(workDir, "archives");
  await mkdir(archivesDir, { recursive: true });
  const archives: string[] = [];
  for (const name of FIXTURE_NAMES) {
    archives.push((await packFixture(name, archivesDir)).file);
  }
  return {
    engineSocket: profile.engineSocket,
    ...(guard.pid !== undefined && { guardPid: guard.pid }),
    image: profile.image,
    engineUrl: `http://${proxy.getHost()}:${proxy.getMappedPort(2375)}`,
    socketDir: join(profile.stateDirectory, "stage"),
    postgresSocket: join(postgresSocketDir, ".s.PGSQL.5432"),
    archives,
  };
}

export type { TestContainer };
