import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GenericContainer,
  Network,
  type StartedNetwork,
  type StartedTestContainer,
  Wait,
} from "testcontainers";
import { startPostgresContainer } from "../containers.js";
import { ENGINE_API, resolveRuntimeImage } from "./engine.js";
import { ISOLATION_RUNTIME_IMAGE } from "./runtime-image.js";
import { stateDirectoryProblem } from "./state-directory.js";

/** The HAProxy image of `docker/compose.extension-isolation.yaml`. */
export const ENGINE_PROXY_IMAGE =
  "haproxy:3.2-alpine@sha256:254e6370f01cd654e0744edf607c67f33777c1b6a9dc0d4b28bcba7171460122";

/**
 * The Engine API policy in front of the guard: a byte-identical copy of core's
 * `docker/extension-engine-proxy/haproxy.cfg` shipped in this package (`check:release-metadata`,
 * rule `release-copied-file`, fails when they differ). Same path from `src/` and `dist/`.
 */
export const ENGINE_PROXY_CONFIG = fileURLToPath(
  new URL("../../isolation/extension-engine-proxy.haproxy.cfg", import.meta.url),
);

/** The guard's fixed listening port (`engine-proxy-main.ts`). */
export const GUARD_PORT = 2376;

/** The guard entry point inside the runtime image (compose's `extension-engine-guard`). */
export const GUARD_MAIN_IN_IMAGE = "/app/dist/extensions/isolated/engine-proxy-main.js";

/** Where the guard container sees the dedicated Engine's socket. */
const GUARD_ENGINE_SOCKET = "/run/extension-engine/engine.sock";

/**
 * Starts HAProxy with the Engine API policy in front of the guard at `guard` (`host:port`), as
 * production runs it (non-root, read-only policy file). Without `network` it uses the default
 * bridge (the guard then listens on the host). `engineUrl` is the proxy's origin on this host.
 */
export async function startEngineProxy(opts: {
  guard: string;
  network?: StartedNetwork;
}): Promise<{ container: StartedTestContainer; engineUrl: string }> {
  let image = new GenericContainer(ENGINE_PROXY_IMAGE)
    .withCopyFilesToContainer([
      { source: ENGINE_PROXY_CONFIG, target: "/usr/local/etc/haproxy/haproxy.cfg" },
    ])
    .withEnvironment({ EXTENSION_ENGINE_GUARD: opts.guard })
    .withUser("99:99")
    .withExposedPorts(2375)
    .withWaitStrategy(Wait.forListeningPorts());
  if (opts.network) image = image.withNetwork(opts.network);
  const container = await image.start();
  return {
    container,
    engineUrl: `http://${container.getHost()}:${container.getMappedPort(2375)}`,
  };
}

/** A container with supplementary groups and a read-only root (no testcontainers builder for them). */
class GuardContainer extends GenericContainer {
  withHardening(groups: number[]): this {
    this.hostConfig.GroupAdd = groups.map(String);
    this.hostConfig.ReadonlyRootfs = true;
    return this;
  }
}

/** The `extensionHost.isolation` block a kernel uses with an {@link IsolationStack}. */
export interface IsolationConfig {
  /** The HAProxy origin in front of the guard. */
  engineUrl: string;
  /** Local immutable runtime image ID on the dedicated Engine. */
  image: string;
  /** The guard's `stage` directory. */
  socketDir: string;
  /** The upstream PostgreSQL Unix socket (present when the stack started PostgreSQL). */
  postgresSocket?: string;
}

/** A running isolation stack ({@link startIsolationStack}). */
export interface IsolationStack {
  isolation: IsolationConfig;
  /** The image reference the guard runs from (also present on the dedicated Engine). */
  runtimeImage: string;
  /** The admin URL of the stack's PostgreSQL (with `postgres`, the default). */
  postgresAdminUrl?: string;
  /** Stops what the stack started (PostgreSQL, HAProxy, the guard, its network); idempotent. */
  stop(): Promise<void>;
}

export interface IsolationStackOptions {
  /** Unix socket of the dedicated (user-namespaced) Engine. */
  engineSocket: string;
  /** Canonical guard state directory with `stage` and `binds` ({@link stateDirectoryProblem}). */
  stateDir: string;
  /**
   * The runtime image: a reference (default {@link ISOLATION_RUNTIME_IMAGE}), pulled on the
   * dedicated Engine when missing there, or the local image ID of an image loaded there that has
   * a tag the default daemon also holds (a runtime built from a core checkout).
   */
  image?: string;
  /**
   * Start a PostgreSQL whose Unix socket the isolated lanes reach (default true). Without it the
   * caller passes its own server and socket to {@link startIsolatedTestKernel}.
   */
  postgres?: boolean;
  /** Aborts the start (what started is stopped). */
  signal?: AbortSignal;
  /** How long the guard may take to answer through HAProxy (default 60 s). */
  readyTimeoutMs?: number;
}

/**
 * Starts the isolated extension host's Engine side from published artifacts only (no core
 * checkout): the Engine guard from the runtime image on the default Docker daemon (as compose's
 * `extension-engine-guard`: the dedicated Engine's socket and the state directory bound in, the
 * tests' user and the socket's group), HAProxy with the shipped policy in front of it on a private
 * network, and by default a PostgreSQL with a host Unix socket. Resolves once the dedicated Engine
 * answers through HAProxy and the guard.
 *
 * Needs Linux, Docker for the containers, and the dedicated Engine prepared as the README of
 * `@capybara-hq/testing/isolation` describes.
 */
export async function startIsolationStack(opts: IsolationStackOptions): Promise<IsolationStack> {
  const { engineSocket, stateDir, signal } = opts;
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (process.platform !== "linux" || uid === undefined || gid === undefined) {
    throw new Error(`The isolation stack needs Linux (this host is ${process.platform})`);
  }
  if (uid === 0) {
    throw new Error("The Engine guard refuses to run as root: run the tests as a user");
  }
  const problem = await stateDirectoryProblem(stateDir, uid);
  if (problem !== undefined) throw new Error(problem);
  const socket = await lstat(engineSocket).catch(() => undefined);
  if (!socket?.isSocket()) throw new Error(`${engineSocket} is not a Unix socket`);
  if (socket.gid === 0) {
    throw new Error(`The dedicated Engine socket ${engineSocket} needs a non-zero group`);
  }

  const stops: (() => Promise<unknown>)[] = [];
  let stopped: Promise<void> | undefined;
  const stop = () => {
    stopped ??= (async () => {
      for (const fn of stops.reverse()) await fn().catch(() => {});
    })();
    return stopped;
  };
  try {
    signal?.throwIfAborted();
    const runtime = await resolveRuntimeImage(
      engineSocket,
      opts.image ?? ISOLATION_RUNTIME_IMAGE,
      signal,
    );
    signal?.throwIfAborted();
    const network = await new Network().start();
    stops.push(() => network.stop());
    const guardLog: string[] = [];
    const guard = await new GuardContainer(runtime.ref)
      .withEntrypoint(["node", GUARD_MAIN_IN_IMAGE])
      .withUser(`${uid}:${gid}`)
      .withHardening([socket.gid])
      .withDroppedCapabilities("ALL")
      .withSecurityOpt("no-new-privileges:true")
      .withEnvironment({
        EXTENSION_ENGINE_SOCKET: GUARD_ENGINE_SOCKET,
        EXTENSION_ENGINE_SOCKET_GID: String(socket.gid),
        EXTENSION_RUNTIME_IMAGE_ID: runtime.id,
        EXTENSION_ENGINE_STATE_DIRECTORY: stateDir,
      })
      .withBindMounts([
        { source: engineSocket, target: GUARD_ENGINE_SOCKET },
        { source: stateDir, target: stateDir },
      ])
      .withNetwork(network)
      .withNetworkAliases("extension-engine-guard")
      .withLogConsumer((stream) => {
        stream.on("data", (line: Buffer | string) => {
          guardLog.push(String(line));
          if (guardLog.length > 50) guardLog.shift();
        });
      })
      .start();
    stops.push(() => guard.stop());
    signal?.throwIfAborted();
    const proxy = await startEngineProxy({
      guard: `extension-engine-guard:${GUARD_PORT}`,
      network,
    });
    stops.push(() => proxy.container.stop());
    await waitForEngine(proxy.engineUrl, opts.readyTimeoutMs ?? 60_000, guardLog, signal);

    let postgresSocket: string | undefined;
    let postgresAdminUrl: string | undefined;
    if (opts.postgres !== false) {
      // Short path: Unix socket paths are limited to about 100 bytes.
      const socketDir = await mkdtemp("/tmp/cis-pg-");
      stops.push(() => rm(socketDir, { recursive: true, force: true }));
      await chmod(socketDir, 0o777);
      const pg = await startPostgresContainer({ socketDir });
      stops.push(() => pg.stop());
      postgresSocket = join(socketDir, ".s.PGSQL.5432");
      postgresAdminUrl = pg.url;
    }
    return {
      isolation: {
        engineUrl: proxy.engineUrl,
        image: runtime.id,
        socketDir: join(stateDir, "stage"),
        ...(postgresSocket !== undefined && { postgresSocket }),
      },
      runtimeImage: runtime.ref,
      ...(postgresAdminUrl !== undefined && { postgresAdminUrl }),
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/**
 * Polls the Engine's `/info` through HAProxy and the guard until it answers 200: the whole chain
 * the kernel's probe walks (guard reachability, then the Engine).
 */
async function waitForEngine(
  engineUrl: string,
  timeoutMs: number,
  guardLog: string[],
  signal: AbortSignal | undefined,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "no answer";
  for (;;) {
    signal?.throwIfAborted();
    try {
      const res = await fetch(`${engineUrl}${ENGINE_API}/info`, {
        signal: AbortSignal.timeout(5_000),
      });
      await res.body?.cancel();
      if (res.status === 200) return;
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = String(error);
    }
    if (Date.now() > deadline) {
      throw new Error(
        `The dedicated Engine did not answer through HAProxy and the guard within ${timeoutMs} ms ` +
          `(${last}); guard log: ${guardLog.join("").trim() || "(empty)"}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
