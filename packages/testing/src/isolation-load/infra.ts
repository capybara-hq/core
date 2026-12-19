import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp } from "node:fs/promises";
import { request } from "node:http";
import { createConnection, createServer, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { KERNEL_ISOLATION_TEST_SEAMS } from "@capybara-hq/kernel";
import { startPostgresContainer, startRedisContainer, type TestContainer } from "../containers.js";
import { TSX_LOADER } from "../dual-replica.js";
import { packFixture } from "../fixtures.js";
import { freeLoopbackPort, GUARD_PORT, startEngineProxy } from "../isolation/stack.js";
import type { IsolationProfile } from "./environment.js";
import { closeGuardState, guardState } from "./guard-state.js";
import { LoadProcessGroup, type LoadWorker } from "./process-group.js";

/** The fixture plugins of the three workloads (`fixtures/extensions/isolation-load-*`). */
export const WORKLOADS = {
  model: { plugin: "isolation-load-model", model: "paced" },
  channel: { plugin: "isolation-load-channel", point: "channel@1" },
  connector: { plugin: "isolation-load-connector", tool: "lookup" },
} as const;

export type Workload = keyof typeof WORKLOADS;
export const FIXTURE_NAMES = Object.values(WORKLOADS).map((w) => w.plugin);

/** Host-only scheduling data from the driver envelope, never from the model input. */
export function modelLoadMembers() {
  const storage = new AsyncLocalStorage<Readonly<{ orgId: string; accountId: string }>>();
  return {
    read: () => storage.getStore(),
    run<T>(orgId: string, accountId: string, fn: () => Promise<T>) {
      if (!orgId || !accountId) throw new Error("Missing driver member");
      return storage.run(Object.freeze({ orgId, accountId }), fn);
    },
  };
}

/**
 * The isolation test seam of the isolated arm: the channel and model fixtures' points admitted
 * isolated, and the driver's member reader of model streams. The isolated arm needs the packed
 * model archive (`sha512`); the model binding takes its identity from that reviewed archive, never
 * from the seam.
 */
export function loadFixtureSeam(
  sha512: string | undefined,
  members?: ReturnType<typeof modelLoadMembers>,
) {
  if (!sha512) throw new Error("Missing model digest");
  return {
    [KERNEL_ISOLATION_TEST_SEAMS]: {
      admission: {
        [WORKLOADS.channel.plugin]: { channelFixture: true as const },
        [WORKLOADS.model.plugin]: { modelProviderFixture: true as const },
      },
      ...(members && { readModelLoadMember: members.read }),
    },
  };
}

export interface IsolationStack {
  engineSocket: string;
  guardPid?: number;
  image: string;
  /** The HAProxy origin in front of the guard, as production uses it. */
  engineUrl: string;
  /** The guard's `stage`: the kernel's `extensionHost.isolation.socketDir`. */
  socketDir: string;
  /** The upstream PostgreSQL Unix socket the per-lane gates connect to. */
  postgresSocket?: string;
  /** Packed fixture archives, the config entries of the isolated arm. */
  archives: string[];
  modelSha512: string;
}

export interface Infra {
  pgAdminUrl: string;
  redisUrl: string;
  /** The fakes on loopback (the in-process control arm). */
  model: { url: string };
  channel: { url: string };
  mcp: { url: string };
  processes: LoadProcessGroup;
  upstream: LoadWorker<{ role: "upstream" }>;
  heavyUpstream?: LoadWorker<{ role: "heavy-upstream" }>;
  diagnostics?: true;
  /**
   * Each step runs a traced sub-window (#1519, coordinator ruling on #2287): every call in it is
   * traced in both arms, and the fakes record the traced calls' visits.
   */
  tracedWindow?: true;
  spans?: true;
  isolation?: IsolationStack;
  stop(): Promise<void>;
}

/** The fakes' URLs an arm uses ({@link upstreamUrls}). */
export interface ArmUpstreams {
  model: string;
  channel: string;
  mcp: string;
  heavyMcp?: string;
}

/**
 * The fakes' URLs for an arm: the isolated arm's on the host address an isolated extension
 * reaches (never loopback: throws when there are none), the control shares the model and channel endpoints when available.
 */
export function upstreamUrls(infra: Infra, kind: "control" | "isolated"): ArmUpstreams {
  const heavy = infra.heavyUpstream?.ready;
  if (kind === "isolated") {
    const isolated = infra.upstream.ready.isolated;
    const heavyMcp = heavy?.isolatedMcp;
    // never loopback for the isolated arm: its lanes would be refused, not measured
    if (!isolated || (heavy !== undefined && heavyMcp === undefined)) {
      throw new Error(
        "The isolated arm has no fake upstream URLs on a host address: start the infrastructure with an isolation profile",
      );
    }
    return { ...isolated, ...(heavyMcp !== undefined && { heavyMcp }) };
  }
  return {
    // With both arms present use the very same endpoint, origin and request bytes.
    model: infra.upstream.ready.isolated?.model ?? infra.model.url,
    channel: infra.upstream.ready.isolated?.channel ?? infra.channel.url,
    mcp: infra.mcp.url,
    ...(heavy && { heavyMcp: heavy.mcp }),
  };
}

// The harness runs from a core checkout: it runs the checkout's guard entry under tsx (HAProxy and
// its policy, a checked copy of the repository's, are shared with `@capybara-hq/testing/isolation`).
const GUARD_MAIN = fileURLToPath(
  new URL("../../../kernel/src/extensions/isolated/engine-proxy-main.ts", import.meta.url),
);
// tsx reads only a tsconfig under the child's cwd; without the repository's the kernel sources it
// imports lose experimentalDecorators (as in dual-replica.ts).
const REPO_TSCONFIG = fileURLToPath(new URL("../../../../tsconfig.base.json", import.meta.url));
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
        // Loopback only: HAProxy shares the host's network and reaches it there, and nothing else
        // may bypass HAProxy's policy (a reference host is a server).
        EXTENSION_ENGINE_GUARD_HOST: "127.0.0.1",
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
  /** Scale: host 1's services, and the run's CA that only the replica processes trust. */
  shared?: (Pick<Infra, "pgAdminUrl" | "redisUrl"> & { caFile: string }) | undefined;
  workDir: string;
  isolation?: IsolationProfile | undefined;
  splitHeavyUpstream?: boolean | undefined;
  diagnostics?: boolean | undefined;
  tracedWindow?: boolean | undefined;
  spans?: boolean | undefined;
}): Promise<Infra> {
  const processes = new LoadProcessGroup(opts.shared !== undefined, opts.shared?.caFile);
  const stops: (() => Promise<unknown>)[] = [];
  let state: Awaited<ReturnType<typeof guardState>> | undefined;
  const stop = async () => {
    await processes.close();
    for (const fn of stops.reverse()) await fn().catch(() => {});
    // Only after the replicas, proxy and guard are gone. Surface any cleanup refusal.
    const owned = state;
    state = undefined;
    if (owned) await closeGuardState(owned);
  };
  try {
    let socketDir: string | undefined;
    if (opts.isolation && !opts.shared) {
      // Short path: Unix socket paths are limited to about 100 bytes.
      socketDir = await mkdtemp("/tmp/cil-pg-");
      await chmod(socketDir, 0o777);
    }
    const [pg, redis] = opts.shared
      ? ([
          { status: "fulfilled", value: { url: opts.shared.pgAdminUrl } },
          { status: "fulfilled", value: { url: opts.shared.redisUrl } },
        ] as const)
      : await Promise.allSettled([
          startPostgresContainer({
            tuned: true,
            ...(socketDir !== undefined && { socketDir }),
          }).then((box) => {
            stops.push(() => box.stop());
            return box;
          }),
          startRedisContainer().then((box) => {
            stops.push(() => box.stop());
            return box;
          }),
        ]);
    if (pg.status === "rejected") throw pg.reason;
    if (redis.status === "rejected") throw redis.reason;
    const diagnosticOptions = opts.diagnostics ? { diagnostics: true as const } : {};
    // the upstreams record the visits of traced calls only (by their call header), so the traced
    // sub-window needs the recording too
    const upstreamOptions =
      opts.diagnostics || opts.tracedWindow ? { diagnostics: true as const } : {};
    // An isolated extension's ctx.net never reaches loopback (net.allowInsecureLoopback does not
    // apply to it), so with isolation the fakes listen on a private host address that the org's
    // allowances admit, as a real internal endpoint is reached
    const host = opts.isolation ? await upstreamHost(opts.isolation.engineSocket) : undefined;
    const hostOption = host === undefined ? {} : { host };
    const upstream = await processes.start("upstream", opts.workDir, {
      role: "upstream",
      ...upstreamOptions,
      ...hostOption,
    });
    const heavyUpstream = opts.splitHeavyUpstream
      ? await processes.start("heavy-upstream", opts.workDir, {
          role: "heavy-upstream",
          ...upstreamOptions,
          ...hostOption,
        })
      : undefined;
    const { model, channel, mcp } = upstream.ready;

    let isolation: IsolationStack | undefined;
    if (opts.isolation) {
      state = await guardState(opts.isolation);
      isolation = await startIsolation(state.profile, socketDir, opts.workDir, stops);
    }
    return {
      pgAdminUrl: pg.value.url,
      redisUrl: redis.value.url,
      model: { url: model },
      channel: { url: channel },
      mcp: { url: mcp },
      upstream,
      ...diagnosticOptions,
      ...(opts.tracedWindow && !opts.diagnostics && { tracedWindow: true as const }),
      ...(opts.spans && { spans: true as const }),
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

/** The Engine API's `bridge` network gateway (IPv4), or undefined when it has none. */
async function bridgeGateway(socketPath: string): Promise<string | undefined> {
  const body = await new Promise<string>((resolve, reject) => {
    const req = request({ socketPath, path: "/networks/bridge", method: "GET" }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        data += chunk;
      });
      res.on("end", () => resolve(res.statusCode === 200 ? data : ""));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
  if (body === "") return undefined;
  const configs = (JSON.parse(body) as { IPAM?: { Config?: { Gateway?: unknown }[] } }).IPAM
    ?.Config;
  return configs
    ?.map((c) => c.Gateway)
    .find((g): g is string => typeof g === "string" && isIP(g) === 4);
}

/**
 * Whether ADDRESS belongs to this host. `networkInterfaces()` lists only running links, and an
 * Engine bridge with no container attached has no carrier: on a scale secondary, which runs no
 * local containers, both bridges are down until the first sandbox starts. Binding to the address
 * works regardless of the link state, and only for a local address.
 */
export async function localAddress(address: string) {
  if (Object.values(networkInterfaces()).some((list) => list?.some((a) => a.address === address)))
    return true;
  return new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen({ host: address, port: 0, exclusive: true }, () =>
      probe.close(() => resolve(true)),
    );
  });
}

/**
 * The host address the fake upstreams listen on with isolation: the bridge gateway of the
 * isolation Engine, else of the default Docker Engine (both a host interface the kernel reaches,
 * like the address of an internal endpoint), checked to be an address of this host. Throws when
 * there is none: never loopback, which an isolated extension's ctx.net must not reach.
 */
async function upstreamHost(engineSocket: string): Promise<string> {
  const candidates = [
    engineSocket,
    process.env.DOCKER_HOST?.replace(/^unix:\/\//, "") ?? "/var/run/docker.sock",
  ];
  for (const socket of candidates) {
    const gateway = await bridgeGateway(socket).catch(() => undefined);
    if (gateway !== undefined && (await localAddress(gateway))) return gateway;
  }
  throw new Error(
    "No host address for the fake upstreams: neither the isolation Engine nor the default Docker Engine has a bridge network whose gateway is an address of this host. Isolated extensions never reach loopback, so the fakes cannot listen there",
  );
}

async function startIsolation(
  profile: IsolationProfile,
  postgresSocketDir: string | undefined,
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
  // HAProxy on the host's network, both it and the guard on loopback: no packet crosses a bridge,
  // so a host whose FORWARD chain drops bridged traffic (br_netfilter, a DROP policy) still
  // carries it, and nothing beyond this host reaches the Engine API.
  const proxy = await startEngineProxy({
    guard: `127.0.0.1:${GUARD_PORT}`,
    loopbackPort: await freeLoopbackPort(),
  });
  stops.push(() => proxy.stop());
  const archivesDir = join(workDir, "archives");
  await mkdir(archivesDir, { recursive: true });
  const archives: string[] = [];
  let modelSha512: string | undefined;
  for (const name of FIXTURE_NAMES) {
    const packed = await packFixture(name, archivesDir);
    archives.push(packed.file);
    if (name === WORKLOADS.model.plugin)
      modelSha512 = createHash("sha512").update(packed.bytes).digest("hex");
  }
  if (!modelSha512) throw new Error("Missing model fixture archive");
  return {
    engineSocket: profile.engineSocket,
    ...(guard.pid !== undefined && { guardPid: guard.pid }),
    image: profile.image,
    engineUrl: proxy.engineUrl,
    socketDir: join(profile.stateDirectory, "stage"),
    ...(postgresSocketDir && { postgresSocket: join(postgresSocketDir, ".s.PGSQL.5432") }),
    archives,
    modelSha512,
  };
}

export type { TestContainer };
