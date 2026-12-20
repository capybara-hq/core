import { randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GenericContainer,
  getContainerRuntimeClient,
  getReaper,
  LABEL_TESTCONTAINERS_SESSION_ID,
  Network,
  StartedNetwork,
  type StartedTestContainer,
  type WaitStrategy,
} from "testcontainers";
import { startPostgresContainer } from "../containers.js";
import { ENGINE_API, resolveRuntimeImage } from "./engine.js";
import {
  containerState,
  demuxDockerLogs,
  lastLines,
  READINESS_LOG_LINES,
  waitUntilReady,
  writeReadableFile,
} from "./readiness.js";
import { ISOLATION_RUNTIME_IMAGE } from "./runtime-image.js";
import { stateDirectoryProblem } from "./state-directory.js";

/**
 * The HAProxy image of `docker/compose.extension-isolation.yaml` (`check:release-metadata`, rule
 * `release-copied-file`, fails when the two differ).
 */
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

/** A free TCP port on 127.0.0.1 (it may be taken again before use; callers start at once). */
export async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === "string") throw new Error("no TCP port");
  return address.port;
}

/** The shipped policy listening on 127.0.0.1:`port` only: its single `bind` line replaced. */
export function loopbackEngineProxyConfig(shipped: string, port: number): string {
  const bind = /^(\s*)bind :2375$/m;
  if (!bind.test(shipped)) throw new Error("The Engine API policy has no `bind :2375` line");
  const config = shipped.replace(bind, `$1bind 127.0.0.1:${port}`);
  if ((config.match(/^\s*bind /gm) ?? []).length !== 1) {
    throw new Error("The Engine API policy must bind exactly once");
  }
  return config;
}

async function loopbackOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** The container calls the readiness wait makes: Dockerode's, narrowed. */
interface WaitedContainer {
  inspect(): Promise<{ State?: { Running?: boolean; ExitCode?: number; Status?: string } }>;
  logs(opts: { stdout: true; stderr: true; tail: number; follow: false }): Promise<Buffer>;
}

/**
 * Ready once `port` accepts a connection on 127.0.0.1: the container's own port on the host
 * network, or its published host port. Fails at once when the container exits, with its exit
 * code and last log lines (#2245: a config HAProxy could not read only timed out before).
 */
export class ListeningOrExited implements WaitStrategy {
  private timeoutMs = 30_000;
  private timeoutSet = false;
  constructor(
    private readonly port: number,
    private readonly published: boolean,
  ) {}
  async waitUntilReady(
    container: WaitedContainer,
    boundPorts: { getBinding(port: number): number },
  ): Promise<void> {
    const port = this.published ? boundPorts.getBinding(this.port) : this.port;
    await waitUntilReady({
      what: `The container listening on 127.0.0.1:${port}`,
      ready: () => loopbackOpen(port),
      state: async () => containerState(await container.inspect()),
      logs: async () =>
        demuxDockerLogs(
          await container.logs({
            stdout: true,
            stderr: true,
            tail: READINESS_LOG_LINES,
            follow: false,
          }),
        ),
      timeoutMs: this.timeoutMs,
    });
  }
  withStartupTimeout(startupTimeoutMs: number): this {
    this.timeoutMs = startupTimeoutMs;
    this.timeoutSet = true;
    return this;
  }
  isStartupTimeoutSet(): boolean {
    return this.timeoutSet;
  }
  getStartupTimeout(): number {
    return this.timeoutMs;
  }
}

/**
 * A private copy of an HAProxy config readable by HAProxy's user 99 (0644 in a 0755 directory),
 * set explicitly so it does not depend on the caller's umask (#2245: under umask 077 the copy was
 * 0600 and HAProxy exited).
 */
async function stageProxyConfig(
  content: string,
  stops: (() => Promise<unknown>)[],
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "capybara-engine-proxy-"));
  stops.push(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o755);
  const config = join(dir, "haproxy.cfg");
  await writeReadableFile(config, content);
  return config;
}

async function startLoopbackEngineProxy(guard: string, port: number): Promise<EngineProxy> {
  const stops: (() => Promise<unknown>)[] = [];
  let stopped: Promise<void> | undefined;
  const stop = () => {
    stopped ??= (async () => {
      for (const fn of stops.reverse()) await fn().catch(() => {});
    })();
    return stopped;
  };
  try {
    const config = await stageProxyConfig(
      loopbackEngineProxyConfig(await readFile(ENGINE_PROXY_CONFIG, "utf8"), port),
      stops,
    );
    const container = await new HardenedContainer(ENGINE_PROXY_IMAGE)
      .withBindMounts([
        { source: config, target: "/usr/local/etc/haproxy/haproxy.cfg", mode: "ro" },
      ])
      .withEnvironment({ EXTENSION_ENGINE_GUARD: guard })
      .withUser("99:99")
      .harden({ memoryBytes: 128 * 1024 * 1024, pids: 32 })
      .withNetworkMode("host")
      .withWaitStrategy(new ListeningOrExited(port, false))
      .start();
    stops.push(() => container.stop());
    return { container, engineUrl: `http://127.0.0.1:${port}`, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** The guard's fixed listening port (`engine-proxy-main.ts`). */
export const GUARD_PORT = 2376;

/** The guard entry point inside the runtime image (compose's `extension-engine-guard`). */
export const GUARD_MAIN_IN_IMAGE = "/app/dist/extensions/isolated/engine-proxy-main.js";

/** Where the guard container sees the dedicated Engine's socket. */
const GUARD_ENGINE_SOCKET = "/run/extension-engine/engine.sock";

/** The guard's network alias on the internal network (compose's service name). */
const GUARD_ALIAS = "extension-engine-guard";

/**
 * The guard refuses every request without this header carrying a 64-hex owner secret (kernel
 * `EXTENSION_ENGINE_OWNER_HEADER`, `extensions/isolated/engine-policy.ts`); the kernel sends its own.
 */
const ENGINE_OWNER_HEADER = "x-capybara-extension-owner";

/** The only host address the HAProxy port is published on. */
export const ENGINE_PROXY_HOST = "127.0.0.1";

/**
 * A container with the compose services' hardening and explicit networks, which testcontainers
 * has no builder for: supplementary groups, a read-only root, no capabilities, no new privileges,
 * memory and process limits, the networks it joins at creation (no default bridge: testcontainers'
 * network aliases would connect the default bridge first) and a port published on loopback only.
 */
class HardenedContainer extends GenericContainer {
  harden(o: { memoryBytes: number; pids: number; groups?: number[] }): this {
    this.hostConfig.ReadonlyRootfs = true;
    this.hostConfig.Memory = o.memoryBytes;
    this.hostConfig.PidsLimit = o.pids;
    if (o.groups) this.hostConfig.GroupAdd = o.groups.map(String);
    return this.withDroppedCapabilities("ALL").withSecurityOpt("no-new-privileges:true");
  }

  /** Joins `primary` (and `more`) when created, with the aliases given per network. */
  onNetworks(primary: string, aliases: Record<string, string[]>): this {
    this.withNetworkMode(primary);
    this.createOpts.NetworkingConfig = {
      EndpointsConfig: Object.fromEntries(
        Object.entries(aliases).map(([name, list]) => [
          name,
          list.length > 0 ? { Aliases: list } : {},
        ]),
      ),
    };
    return this;
  }

  /** Publishes `port` on {@link ENGINE_PROXY_HOST} only, on an ephemeral host port. */
  publishOnLoopback(port: number): this {
    this.withExposedPorts(port);
    this.hostConfig.PortBindings = {
      ...this.hostConfig.PortBindings,
      [`${port}/tcp`]: [{ HostIp: ENGINE_PROXY_HOST, HostPort: "0" }],
    };
    return this;
  }
}

/**
 * Creates a Docker network with `Internal: true` (no route off the host, as compose's
 * `extension-engine` networks), cleaned up by the testcontainers reaper with the session.
 */
export async function startInternalNetwork(): Promise<StartedNetwork> {
  const client = await getContainerRuntimeClient();
  const reaper = await getReaper(client);
  const name = `capybara-extension-engine-${randomUUID()}`;
  const network = await client.network.create({
    Name: name,
    CheckDuplicate: true,
    Driver: "bridge",
    Internal: true,
    Attachable: false,
    Ingress: false,
    EnableIPv6: false,
    Labels: { "org.testcontainers": "true", [LABEL_TESTCONTAINERS_SESSION_ID]: reaper.sessionId },
  });
  return new StartedNetwork(client, name, network);
}

/** What `docker inspect` says about a container's networks and published ports. */
async function inspectContainer(id: string): Promise<{
  networks: string[];
  bindings: { port: string; hostIp: string }[];
}> {
  const client = await getContainerRuntimeClient();
  const info = await client.container.inspect(client.container.getById(id));
  return {
    networks: Object.keys(info.NetworkSettings.Networks ?? {}),
    bindings: Object.entries(info.HostConfig.PortBindings ?? {}).flatMap(([port, list]) =>
      ((list ?? []) as { HostIp?: string }[]).map((b) => ({ port, hostIp: b.HostIp ?? "" })),
    ),
  };
}

/**
 * Throws unless every published port of the container binds {@link ENGINE_PROXY_HOST} only (an
 * empty host IP means every interface).
 */
export function assertLoopbackOnly(bindings: { port: string; hostIp: string }[]): void {
  const open = bindings.filter((b) => b.hostIp !== ENGINE_PROXY_HOST);
  if (bindings.length === 0 || open.length > 0) {
    throw new Error(
      `The Engine API proxy must publish only on ${ENGINE_PROXY_HOST}, not ${
        open.map((b) => `${b.port} on ${b.hostIp || "every interface"}`).join(", ") || "nothing"
      }`,
    );
  }
}

/**
 * Throws unless the guard joined exactly the internal network (no default bridge, no port
 * forwarder): it holds the dedicated Engine's socket and must not reach anything else.
 */
export function assertInternalOnly(networks: string[], internal: string): void {
  if (networks.length !== 1 || networks[0] !== internal) {
    throw new Error(
      `The Engine guard must join only the internal network ${internal}, not ${networks.join(", ") || "none"}`,
    );
  }
}

/** A running Engine API proxy ({@link startEngineProxy}). */
export interface EngineProxy {
  container: StartedTestContainer;
  /** The proxy's origin on this host, always `http://127.0.0.1:<port>`. */
  engineUrl: string;
  /** Stops the proxy and the network it published on; idempotent. */
  stop(): Promise<void>;
}

/**
 * Starts HAProxy with the Engine API policy in front of the guard at `guard` (`host:port`) with
 * compose's hardening (user 99, read-only root and policy file, no capabilities, no new
 * privileges, 128 MiB, 32 processes), its port published on 127.0.0.1 only (checked after the
 * start). With `internal`, it also joins that internal network to reach the guard there and
 * publishes from a network of its own; without, it uses the default bridge (the isolation-load
 * harness, whose guard listens on the host).
 */
export async function startEngineProxy(opts: {
  guard: string;
  internal?: StartedNetwork;
  /**
   * Share the host's network and listen on 127.0.0.1 at this port only, for a guard on the host's
   * loopback (`guard` `127.0.0.1:…`). No packet crosses a bridge, so the host's FORWARD chain
   * (br_netfilter with a DROP policy on a Docker host) never sees the proxy's traffic. The policy
   * is the shipped one with only its `bind` line changed.
   */
  loopbackPort?: number;
}): Promise<EngineProxy> {
  if (opts.loopbackPort !== undefined)
    return startLoopbackEngineProxy(opts.guard, opts.loopbackPort);
  const stops: (() => Promise<unknown>)[] = [];
  let stopped: Promise<void> | undefined;
  const stop = () => {
    stopped ??= (async () => {
      for (const fn of stops.reverse()) await fn().catch(() => {});
    })();
    return stopped;
  };
  try {
    // the shipped file's own mode follows the checkout's umask: hand HAProxy a readable copy
    const config = await stageProxyConfig(await readFile(ENGINE_PROXY_CONFIG, "utf8"), stops);
    const image = new HardenedContainer(ENGINE_PROXY_IMAGE)
      .withBindMounts([
        { source: config, target: "/usr/local/etc/haproxy/haproxy.cfg", mode: "ro" },
      ])
      .withEnvironment({ EXTENSION_ENGINE_GUARD: opts.guard })
      .withUser("99:99")
      .harden({ memoryBytes: 128 * 1024 * 1024, pids: 32 })
      .publishOnLoopback(2375)
      .withWaitStrategy(new ListeningOrExited(2375, true));
    if (opts.internal) {
      const front = await new Network().start();
      stops.push(() => front.stop());
      image.onNetworks(front.getName(), { [front.getName()]: [], [opts.internal.getName()]: [] });
    }
    const container = await image.start();
    stops.push(() => container.stop());
    assertLoopbackOnly((await inspectContainer(container.getId())).bindings);
    return {
      container,
      engineUrl: `http://${ENGINE_PROXY_HOST}:${container.getMappedPort(2375)}`,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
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
  /** The guard container (on the internal network only), e.g. to probe its isolation. */
  guard: StartedTestContainer;
  /** The HAProxy container (published on 127.0.0.1 only). */
  proxy: StartedTestContainer;
  /** Stops what the stack started (PostgreSQL, HAProxy, the guard, its networks); idempotent. */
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
 * tests' user and the socket's group, read-only root, no capabilities, 1 GiB and 32 processes) on
 * an internal network only (checked: it cannot reach the host's other networks or the internet),
 * HAProxy with the shipped policy in front of it ({@link startEngineProxy}: on that network and
 * published on 127.0.0.1 only), and by default a PostgreSQL with a host Unix socket. Resolves once the dedicated Engine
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
    // compose's two internal networks in one: the guard and HAProxy meet here, nothing leaves
    const internal = await startInternalNetwork();
    stops.push(() => internal.stop());
    const guardLog: string[] = [];
    const guard = await new HardenedContainer(runtime.ref)
      .withEntrypoint(["node", GUARD_MAIN_IN_IMAGE])
      .withUser(`${uid}:${gid}`)
      .harden({ memoryBytes: 1024 * 1024 * 1024, pids: 32, groups: [socket.gid] })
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
      .onNetworks(internal.getName(), { [internal.getName()]: [GUARD_ALIAS] })
      .withLogConsumer((stream) => {
        stream.on("data", (line: Buffer | string) => {
          guardLog.push(String(line));
          if (guardLog.length > 50) guardLog.shift();
        });
      })
      .start();
    stops.push(() => guard.stop());
    assertInternalOnly((await inspectContainer(guard.getId())).networks, internal.getName());
    signal?.throwIfAborted();
    const proxy = await startEngineProxy({ guard: `${GUARD_ALIAS}:${GUARD_PORT}`, internal });
    stops.push(() => proxy.stop());
    const proxyLog = await tailLogs(proxy.container);
    const client = await getContainerRuntimeClient();
    const watched = [
      { name: "the guard", id: guard.getId(), log: guardLog },
      { name: "HAProxy", id: proxy.container.getId(), log: proxyLog },
    ];
    await waitForEngine(
      proxy.engineUrl,
      opts.readyTimeoutMs ?? 60_000,
      signal,
      () => [`guard log: ${tail(guardLog)}`, `HAProxy log: ${tail(proxyLog)}`].join("; "),
      // fail at once when one of them exited (#2245), with its exit code and last log lines
      async () => {
        for (const c of watched) {
          const state = containerState(await client.container.getById(c.id).inspect());
          if (!state.running)
            return `${c.name} exited (exit code ${state.exitCode ?? "unknown"}, ${state.status}); last log lines:\n${lastLines(c.log.join(""))}`;
        }
        return undefined;
      },
    );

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
      guard,
      proxy: proxy.container,
      ...(postgresAdminUrl !== undefined && { postgresAdminUrl }),
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Keeps the last 50 log chunks of a started container. */
async function tailLogs(container: StartedTestContainer): Promise<string[]> {
  const lines: string[] = [];
  const stream = await container.logs();
  stream.on("data", (line: Buffer | string) => {
    lines.push(String(line));
    if (lines.length > 50) lines.shift();
  });
  stream.on("error", () => {});
  return lines;
}

const tail = (lines: string[]) => lines.join("").trim() || "(empty)";

/**
 * Polls the Engine's `/info` through HAProxy and the guard until it answers 200: the whole chain
 * the kernel's probe walks (guard reachability, then the Engine). The guard refuses a request
 * without an owner secret, so the probe sends a fresh one, as the kernel does.
 */
export async function waitForEngine(
  engineUrl: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  diagnostics: () => string,
  exited: () => Promise<string | undefined> = async () => undefined,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const owner = randomBytes(32).toString("hex");
  let last = "no answer";
  for (;;) {
    signal?.throwIfAborted();
    try {
      const res = await fetch(`${engineUrl}${ENGINE_API}/info`, {
        headers: { [ENGINE_OWNER_HEADER]: owner },
        signal: AbortSignal.timeout(5_000),
      });
      if (res.status === 200) {
        await res.body?.cancel().catch(() => {});
        return;
      }
      const body = (await res.text().catch(() => "")).trim().slice(0, 200);
      last = `HTTP ${res.status}${body ? ` ${body}` : ""}`;
    } catch (error) {
      last = String(error);
    }
    const gone = await exited();
    if (gone !== undefined)
      throw new Error(`The dedicated Engine's chain is down before it answered (${last}): ${gone}`);
    if (Date.now() > deadline) {
      throw new Error(
        `The dedicated Engine did not answer through HAProxy and the guard within ${timeoutMs} ms ` +
          `(${last}); ${diagnostics()}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
