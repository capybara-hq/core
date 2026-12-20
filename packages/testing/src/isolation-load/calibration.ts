import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  extensionContainerOptions,
  guardCapacity,
  SANDBOX_RPC_SOCKET,
  sandboxBind,
} from "@capybara-hq/kernel";
import pg from "pg";
import { runnerArgv, runnerEnv } from "../dual-replica.js";
import { engineGet, engineRequest } from "../isolation/engine.js";
import {
  containerState,
  logText,
  READINESS_LOG_LINES,
  waitUntilReady,
  writeReadableFile,
} from "../isolation/readiness.js";
import { waitForEngine } from "../isolation/stack.js";
import type { LoadedSample, ProbeRequest } from "./calibration-entry.js";
import { type Calibration, CHAIN_KINDS, type ChainKind, probeRate, RULES } from "./expectation.js";
import { KERNEL_SLICE, LANES_SLICE, requireSlice } from "./slices.js";

/**
 * The calibration's harness side (#1519 hardware-derived expectations): it prepares the probes
 * with the run's stack up and drives the probe process (`calibration-entry.ts`). Linux with the
 * isolation profile only, like the isolated arm.
 */

const ENTRY = fileURLToPath(
  new URL(`./calibration-entry${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);
/** Labels the probe containers, which are not lanes: the monitor and the guard never count them. */
export const PROBE_LABEL = "com.capybara.isolation-load.calibration-probe";

/** The probe container: echoes every byte on the socket mount, nothing else. */
const CONTAINER_SOURCE = `const s=require("node:net").connect(${JSON.stringify(SANDBOX_RPC_SOCKET)});s.setNoDelay(true);s.on("connect",()=>s.pipe(s));s.on("error",()=>process.exit(1));s.on("close",()=>process.exit(0));`;

/** The echo process on the kernel host for the `unix` round trips. Ends when its stdin closes. */
const ECHO_SOURCE = `const net=require("node:net");net.createServer((s)=>{s.setNoDelay(true);s.pipe(s);}).listen(process.argv[1]);process.stdin.on("end",()=>process.exit(0));process.stdin.resume();`;

/**
 * A probe container with a lane's resources: the guard's container options for a `standard` lane
 * (CPU quota over the lane period, memory, user, seccomp, read-only root, no network) on the
 * isolation Engine's user namespace, with the probe socket at the lane's RPC socket mount. Only
 * the entry point and the labels differ.
 */
export async function laneProbeContainer(
  engineSocket: string,
  image: string,
  socket: string,
): Promise<Record<string, unknown>> {
  const answer = await engineGet(engineSocket, "/info");
  const info = JSON.parse(answer.body) as { MemTotal?: unknown; NCPU?: unknown };
  const capacity = guardCapacity({}, { memTotal: info.MemTotal, ncpu: info.NCPU });
  const lane = extensionContainerOptions(
    image,
    [sandboxBind(socket, SANDBOX_RPC_SOCKET)],
    randomUUID(),
    "standard",
    capacity,
  );
  return {
    ...lane,
    Entrypoint: ["/usr/local/bin/node"],
    Cmd: ["-e", CONTAINER_SOURCE],
    Labels: { [PROBE_LABEL]: "1" },
    OpenStdin: false,
    StdinOnce: false,
    AttachStdin: false,
    AttachStderr: false,
  };
}

/**
 * The lane start probe's extension: a manifest with an empty setup, the least a lane start can
 * initialize. Plain files, staged by the kernel's own sandbox start like any package tree.
 */
const START_PROBE_ENTRY = "probe.mjs";
export const START_PROBE_SOURCE = `export default { name: "isolation-load-start-probe", version: "0.1.0", sdk: ">=0.0.0-0", provides: [], setup() {} };\n`;

/** The 100,000-row calibration table for the indexed row reads, in the run's PostgreSQL. */
async function prepareCalibrationTable(pgUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: pgUrl });
  await client.connect();
  try {
    await client.query(
      "CREATE TABLE IF NOT EXISTS capybara_calibration (id integer PRIMARY KEY, v integer NOT NULL)",
    );
    await client.query(
      `INSERT INTO capybara_calibration SELECT g, g FROM generate_series(1, ${RULES.calibrationRows}) g ON CONFLICT DO NOTHING`,
    );
    await client.query("ANALYZE capybara_calibration");
  } finally {
    await client.end();
  }
}

async function waitForSocket(path: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    if ((await stat(path).catch(() => undefined))?.isSocket()) return;
    if (child.exitCode !== null) throw new Error("The calibration echo process exited");
    if (Date.now() > deadline) throw new Error("The calibration echo process did not listen");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export interface CalibrationProbe {
  /** Idle chain probe, CPU probe and `path`; the lane start probe only when asked (before a run). */
  calibrate(options: { laneStart: boolean }): Promise<Calibration>;
  /** Starts the loaded chain probe at the rate a window of this length needs. */
  startLoaded(windowMs: number): Promise<void>;
  stopLoaded(): Promise<LoadedSample[]>;
  close(): Promise<void>;
}

export async function startCalibrationProbe(opts: {
  outDir: string;
  engineSocket: string;
  /** The guard's origin and stage, for the lane start probe. */
  engineUrl: string;
  stagingDir: string;
  image: string;
  pgUrl: string;
  /** A `--reference-host` run: the probe must run in the kernel slice, its container in lanes. */
  referenceHost?: boolean;
  /**
   * Harness self-tests only: each probe takes this share of its rule's sample count (at least
   * one), so a smoke exercises every probe in seconds. The counts then fall below the rules'
   * floors, so the run's latency rows are no data, never judged; a reference-host run refuses it.
   */
  sampleScale?: number;
  log?: (line: string) => void;
}): Promise<CalibrationProbe> {
  const log = opts.log ?? (() => {});
  const scale = opts.sampleScale ?? 1;
  if (!(scale > 0 && scale <= 1)) throw new Error("The calibration sample scale must be in (0, 1]");
  if (scale < 1 && opts.referenceHost)
    throw new Error("A reference-host calibration takes every rule's full sample count");
  const scaled = (count: number) => Math.max(1, Math.ceil(count * scale));
  // A listening loopback proxy does not establish that the guard can reach the Engine.
  // Check the full route outside measurement, before allocating any probe resources.
  await waitForEngine(opts.engineUrl, 30_000, undefined, () => "calibration startup");
  await prepareCalibrationTable(opts.pgUrl);
  // Unix socket paths are short: keep them under the system temporary directory.
  const dir = await mkdtemp(join(tmpdir(), "cap-cal-"));
  await chmod(dir, 0o755);
  const unixSocket = join(dir, "unix.sock");
  const ipcSocket = join(dir, "ipc.sock");
  const startProbe = join(dir, "start-probe");
  // modes set explicitly, not left to the caller's umask (#2245): a lane runs as another user
  await mkdir(startProbe);
  await chmod(startProbe, 0o755);
  await writeReadableFile(join(startProbe, "package.json"), '{"type":"module"}\n');
  await writeReadableFile(join(startProbe, START_PROBE_ENTRY), START_PROBE_SOURCE);
  const echo = spawn(process.execPath, ["-e", ECHO_SOURCE, unixSocket], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  await waitForSocket(unixSocket, echo);
  const logs = join(opts.outDir, "logs");
  await mkdir(logs, { recursive: true });
  const logFile = openSync(join(logs, "calibration-probe.log"), "a");
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, runnerArgv(ENTRY), {
      env: runnerEnv(ENTRY),
      stdio: ["ignore", logFile, logFile, "ipc"],
    });
  } finally {
    closeSync(logFile);
  }
  let sequence = 0;
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  child.on("message", (raw: { id: number; ok: boolean; result?: unknown; error?: string }) => {
    const task = pending.get(raw.id);
    pending.delete(raw.id);
    if (raw.ok) task?.resolve(raw.result);
    else task?.reject(new Error(`Calibration probe: ${raw.error}`));
  });
  child.once("exit", () => {
    for (const task of pending.values()) task.reject(new Error("The calibration probe exited"));
    pending.clear();
  });
  const call = <T>(request: ProbeRequest) =>
    new Promise<T>((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      child.send({ id, request });
    });
  let container: string | undefined;
  const close = async () => {
    await call({ op: "close" }).catch(() => {});
    if (container)
      await engineRequest(opts.engineSocket, {
        method: "DELETE",
        path: `/containers/${container}?force=true`,
      }).catch(() => {});
    echo.stdin?.end();
    child.kill();
    await rm(dir, { recursive: true, force: true });
  };
  try {
    if (opts.referenceHost) {
      if (child.pid === undefined || echo.pid === undefined)
        throw new Error("The calibration processes did not start");
      await requireSlice(child.pid, KERNEL_SLICE, "the calibration probe process");
      await requireSlice(echo.pid, KERNEL_SLICE, "the calibration echo process");
    }
    await call({ op: "open", ipcSocket, unixSocket, pgUrl: opts.pgUrl });
    const created = await engineRequest(opts.engineSocket, {
      method: "POST",
      path: `/containers/create?name=capybara-calibration-${randomUUID()}`,
      body: await laneProbeContainer(opts.engineSocket, opts.image, ipcSocket),
      timeoutMs: 30_000,
    });
    if (created.status !== 201)
      throw new Error(`The probe container was not created (HTTP ${created.status})`);
    container = (JSON.parse(created.body) as { Id: string }).Id;
    const started = await engineRequest(opts.engineSocket, {
      method: "POST",
      path: `/containers/${container}/start`,
      timeoutMs: 30_000,
    });
    if (started.status !== 204)
      throw new Error(`The probe container did not start (HTTP ${started.status})`);
    // ready once it connected to the probe's socket; fails at once when it exited (#2245)
    let connected = false;
    const connecting = call({ op: "connected" }).then(() => {
      connected = true;
    });
    connecting.catch(() => {});
    const id = container;
    await waitUntilReady({
      what: "The chain probe container",
      ready: async () => connected,
      state: async () =>
        containerState(
          JSON.parse((await engineGet(opts.engineSocket, `/containers/${id}/json`)).body),
        ),
      logs: async () =>
        logText(
          (
            await engineGet(
              opts.engineSocket,
              `/containers/${id}/logs?stdout=1&stderr=1&tail=${READINESS_LOG_LINES}`,
            )
          ).body,
        ),
    });
    if (opts.referenceHost) {
      // the chain probe's lane side runs where lanes run
      const inspected = await engineGet(opts.engineSocket, `/containers/${container}/json`);
      const pid = (JSON.parse(inspected.body) as { State?: { Pid?: unknown } }).State?.Pid;
      if (typeof pid !== "number" || pid <= 0)
        throw new Error("The probe container has no process to place");
      await requireSlice(pid, LANES_SLICE, "the chain probe container");
    }
  } catch (error) {
    await close();
    throw error;
  }
  return {
    async calibrate({ laneStart }) {
      const at = new Date().toISOString();
      const chainIdle: Partial<Record<ChainKind, number[]>> = {};
      for (const kind of CHAIN_KINDS) {
        log(`Calibration: idle chain probe (${kind})`);
        chainIdle[kind] = await call<number[]>({
          op: "idle",
          kind,
          count: scaled(RULES.idleChainSamples),
        });
      }
      log("Calibration: CPU probe and path benchmarks");
      const cpu = await call<number[]>({ op: "cpu", count: scaled(RULES.cpuSamples) });
      const { path, missing } = await call<Pick<Calibration, "path" | "missing">>({
        op: "path",
        warmup: scaled(RULES.pathWarmup),
        samples: scaled(RULES.pathSamples),
      });
      let laneStartSamples: number[] | undefined;
      if (laneStart) {
        const starts = scaled(RULES.laneStartSamples);
        log(`Calibration: lane start probe (${starts} starts through the guard)`);
        laneStartSamples = await call<number[]>({
          op: "lane-start",
          count: starts,
          engineUrl: opts.engineUrl,
          image: opts.image,
          stagingDir: opts.stagingDir,
          packageRoot: startProbe,
          // the probe tree this harness wrote is its reviewed package
          packageFiles: Object.fromEntries(
            [
              ["package.json", '{"type":"module"}\n'],
              [START_PROBE_ENTRY, START_PROBE_SOURCE],
            ].map(([path, text]) => [
              path,
              createHash("sha256")
                .update(text as string)
                .digest("hex"),
            ]),
          ),
          entry: START_PROBE_ENTRY,
        });
      }
      return {
        at,
        chainIdle,
        cpu,
        path,
        ...(missing && Object.keys(missing).length > 0 && { missing }),
        ...(laneStartSamples && { laneStart: laneStartSamples }),
      };
    },
    startLoaded: (windowMs) => call({ op: "loaded-start", rate: probeRate(windowMs) }),
    stopLoaded: () => call<LoadedSample[]>({ op: "loaded-stop" }),
    close,
  };
}
