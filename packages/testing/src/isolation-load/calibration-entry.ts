import { createHash } from "node:crypto";
import { request } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { decodeFrame, encodeFrame, readFrameHeader } from "@capybara-hq/kernel";
import pg from "pg";
import { ENGINE_API } from "../isolation/engine.js";
import {
  type ChainKind,
  INVENTORY,
  type InventoryRow,
  inventoryComponents,
  type PathComponent,
  RULES,
} from "./expectation.js";
import { WARM_CALL_FRAMES } from "./path-fixtures.js";

/**
 * The calibration's probe process (#1519 hardware-derived expectations), a Node process on the
 * kernel host beside the replicas. It does every probe with minimal probe code, never the
 * platform's: the chain probe's `ipc` round trips with the probe container, its `unix` round
 * trips with the echo process and its PostgreSQL round trips; the lane start probe; the CPU probe
 * and the `path` benchmarks. The harness drives it over the IPC channel (`calibration.ts`).
 */

export type ProbeRequest =
  | {
      op: "open";
      /** Where the probe container's socket mount connects. */
      ipcSocket: string;
      /** The echo process on the kernel host. */
      unixSocket: string;
      pgUrl: string;
    }
  | { op: "idle"; kind: ChainKind; count: number }
  | { op: "loaded-start"; rate: number }
  | { op: "loaded-stop" }
  | { op: "cpu"; count: number }
  | { op: "path" }
  | {
      op: "lane-start";
      count: number;
      engineSocket: string;
      /** The probe container's create body, with the socket mount for this probe. */
      container: Record<string, unknown>;
      /** The socket that container connects to. */
      socket: string;
    }
  | { op: "close" };

export interface LoadedSample {
  kind: ChainKind;
  /** Wall clock at the sample's start, ms. */
  at: number;
  ms: number;
}

/** A peer that echoes every byte: one round trip is one fixed-size frame there and back. */
class Echo {
  private buffered = 0;
  private wake: (() => void) | undefined;
  private readonly frame = Buffer.alloc(RULES.frameBytes, 0x5a);
  constructor(private readonly socket: Socket) {
    this.frame.writeUInt32BE(RULES.frameBytes - 4, 0);
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => {
      this.buffered += chunk.length;
      if (this.buffered >= RULES.frameBytes) this.wake?.();
    });
  }
  roundTrip(): Promise<void> {
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error("The probe peer closed"));
      this.socket.once("close", fail);
      this.wake = () => {
        this.buffered -= RULES.frameBytes;
        this.wake = undefined;
        this.socket.off("close", fail);
        resolve();
      };
      this.socket.write(this.frame);
    });
  }
  close() {
    this.socket.destroy();
  }
}

function accept(path: string): { server: Server; peer: Promise<Socket> } {
  let resolvePeer!: (socket: Socket) => void;
  const peer = new Promise<Socket>((resolve) => {
    resolvePeer = resolve;
  });
  const server = createServer((socket) => {
    server.close();
    resolvePeer(socket);
  });
  server.listen(path);
  return { server, peer };
}

let ipc: Echo | undefined;
let unix: Echo | undefined;
let client: pg.Client | undefined;
let loaded: { stop: boolean; samples: LoadedSample[]; done: Promise<void> } | undefined;

async function chain(row: InventoryRow, ipcPeer: Echo, unixPeer: Echo | undefined) {
  for (let i = 0; i < row.ipc; i++) await ipcPeer.roundTrip();
  for (let i = 0; i < row.unix; i++) await (unixPeer as Echo).roundTrip();
  for (let i = 0; i < row.pgSelect; i++) await client?.query("SELECT 1");
  for (let i = 0; i < row.pgIndexedRow; i++)
    await client?.query("SELECT v FROM capybara_calibration WHERE id = $1", [
      1 + Math.floor(Math.random() * RULES.calibrationRows),
    ]);
}

async function chainSample(kind: ChainKind): Promise<number> {
  if (!ipc || !client) throw new Error("The chain probe is not open");
  const started = performance.now();
  await chain(INVENTORY[kind], ipc, unix);
  return performance.now() - started;
}

const KINDS: readonly ChainKind[] = ["warm", "cold", "first-delta"];

function startLoaded(rate: number) {
  const state = { stop: false, samples: [] as LoadedSample[], done: Promise.resolve() };
  const interval = 1_000 / rate;
  state.done = (async () => {
    let next = performance.now();
    while (!state.stop) {
      // one probe call per kind each tick, in series
      for (const kind of KINDS) {
        const at = performance.timeOrigin + performance.now();
        state.samples.push({ kind, at, ms: await chainSample(kind) });
      }
      next += interval;
      const wait = next - performance.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      else next = performance.now();
    }
  })();
  return state;
}

/** SHA-256 over a constant 64 KiB buffer, 1,000 times: one CPU probe sample. */
const CPU_BUFFER = Buffer.from(
  Array.from({ length: RULES.cpuProbeBytes }, (_, i) => (i * 31 + 7) & 0xff),
);
function cpuSample(): number {
  const started = performance.now();
  for (let i = 0; i < RULES.cpuProbeRounds; i++) createHash("sha256").update(CPU_BUFFER).digest();
  return performance.now() - started;
}

const FRAME_LIMIT = 16 * 1024 * 1024;
const FRAMES = WARM_CALL_FRAMES;

/**
 * One frame's coding with the kernel's real code: encode, read the header and decode, cycling
 * through the warm call's six recorded frames.
 */
function frameCodingSample(index: number): number {
  const frame = FRAMES[index % FRAMES.length];
  if (!frame) throw new Error("No path frame");
  const started = performance.now();
  const bytes = encodeFrame(frame, FRAME_LIMIT, FRAME_LIMIT);
  const header = readFrameHeader(bytes.subarray(0, 4));
  decodeFrame(bytes.subarray(4, 4 + header.length), header.binary, 60_000);
  return performance.now() - started;
}

/**
 * The benchmarks that exist: a component's real code alone. The others need a kernel seam that
 * runs them without the rest of the platform and are reported missing, so the calibration is no
 * data until they land.
 */
const BENCHMARKS: Partial<Record<PathComponent, (index: number) => number>> = {
  "frame-coding": frameCodingSample,
};
const MISSING_REASON =
  "no standalone benchmark of its real code yet: needs a kernel seam (#1519 follow-up)";

function pathBenchmarks() {
  const path: Partial<Record<PathComponent, number[]>> = {};
  const missing: Partial<Record<PathComponent, string>> = {};
  for (const component of inventoryComponents()) {
    const bench = BENCHMARKS[component];
    if (!bench) {
      missing[component] = MISSING_REASON;
      continue;
    }
    for (let i = 0; i < RULES.pathWarmup; i++) bench(i);
    path[component] = Array.from({ length: RULES.pathSamples }, (_, i) => bench(i));
  }
  return { path, missing };
}

function engine(socket: string, method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        socketPath: socket,
        path: `${ENGINE_API}${path}`,
        method,
        timeout: 30_000,
        ...(data !== undefined && {
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(data),
          },
        }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("The Engine did not answer in time")));
    req.on("error", reject);
    req.end(data);
  });
}

/**
 * One lane-start-shaped sample: a container start on the isolation Engine with the runtime image
 * and a probe `node` that connects to the socket mount, then the start protocol's crossings
 * (`ipc` with the container, `unix` on the kernel host). Removing the container is not timed.
 */
async function laneStartSample(probe: Extract<ProbeRequest, { op: "lane-start" }>) {
  const { server, peer } = accept(probe.socket);
  await new Promise((resolve) => server.once("listening", resolve));
  const { chmod } = await import("node:fs/promises");
  await chmod(probe.socket, 0o666);
  const started = performance.now();
  let id: string | undefined;
  try {
    const created = await engine(probe.engineSocket, "POST", "/containers/create", probe.container);
    if (created.status !== 201) throw new Error(`Probe container create: HTTP ${created.status}`);
    id = (JSON.parse(created.body) as { Id: string }).Id;
    const run = await engine(probe.engineSocket, "POST", `/containers/${id}/start`);
    if (run.status !== 204) throw new Error(`Probe container start: HTTP ${run.status}`);
    const echo = new Echo(await peer);
    for (let i = 0; i < INVENTORY["lane-start"].ipc; i++) await echo.roundTrip();
    for (let i = 0; i < INVENTORY["lane-start"].unix; i++) await unix?.roundTrip();
    const ms = performance.now() - started;
    echo.close();
    return ms;
  } finally {
    server.close();
    if (id) await engine(probe.engineSocket, "DELETE", `/containers/${id}?force=true`);
    const { rm } = await import("node:fs/promises");
    await rm(probe.socket, { force: true });
  }
}

async function handle(message: ProbeRequest): Promise<unknown> {
  switch (message.op) {
    case "open": {
      const { server, peer } = accept(message.ipcSocket);
      await new Promise((resolve) => server.once("listening", resolve));
      const { chmod } = await import("node:fs/promises");
      await chmod(message.ipcSocket, 0o666);
      const unixSocket = connect(message.unixSocket);
      await new Promise((resolve, reject) => {
        unixSocket.once("connect", resolve);
        unixSocket.once("error", reject);
      });
      unix = new Echo(unixSocket);
      client = new pg.Client({ connectionString: message.pgUrl });
      await client.connect();
      // the container connects once it runs: `connected` answers when it has
      ipcPeer = peer.then((socket) => {
        ipc = new Echo(socket);
      });
      return null;
    }
    case "idle": {
      await ipcPeer;
      const samples: number[] = [];
      for (let i = 0; i < message.count; i++) samples.push(await chainSample(message.kind));
      return samples;
    }
    case "loaded-start":
      await ipcPeer;
      if (loaded) throw new Error("The loaded chain probe is already running");
      loaded = startLoaded(message.rate);
      return null;
    case "loaded-stop": {
      const current = loaded;
      loaded = undefined;
      if (!current) return [];
      current.stop = true;
      await current.done;
      return current.samples;
    }
    case "cpu":
      return Array.from({ length: message.count }, cpuSample);
    case "path":
      return pathBenchmarks();
    case "lane-start": {
      const samples: number[] = [];
      for (let i = 0; i < message.count; i++) samples.push(await laneStartSample(message));
      return samples;
    }
    case "close":
      ipc?.close();
      unix?.close();
      await client?.end().catch(() => {});
      setImmediate(() => process.exit(0));
      return null;
  }
}

let ipcPeer: Promise<void> = Promise.resolve();

process.on("message", (raw: { id: number; request: ProbeRequest }) => {
  handle(raw.request).then(
    (result) => process.send?.({ id: raw.id, ok: true, result }),
    (error: unknown) =>
      process.send?.({
        id: raw.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }),
  );
});
process.on("disconnect", () => process.exit(0));
