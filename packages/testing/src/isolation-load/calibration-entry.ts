import { createHash, randomUUID } from "node:crypto";
import { connect, createServer, type Server, type Socket } from "node:net";
import {
  childErrorDetail,
  decodeFrame,
  encodeFrame,
  IsolatedRpcPeer,
  openPathBenches,
  readFrameHeader,
  startExtensionSandbox,
} from "@capybara-hq/kernel";
import pg from "pg";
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
  | { op: "connected" }
  | { op: "idle"; kind: ChainKind; count: number }
  | { op: "loaded-start"; rate: number }
  | { op: "loaded-stop" }
  | { op: "cpu"; count: number }
  | { op: "path"; warmup: number; samples: number }
  | {
      op: "lane-start";
      count: number;
      /** The guard's origin (HAProxy in front of it), as the kernel's lanes use it. */
      engineUrl: string;
      image: string;
      /** The guard's stage: the kernel's `extensionHost.isolation.socketDir`. */
      stagingDir: string;
      /** The probe extension's package tree, its file digests and its entry. */
      packageRoot: string;
      packageFiles: Record<string, string>;
      entry: string;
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
 * through the warm call's twelve recorded frames.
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
 * Every component's benchmark: frame coding here, the others through the kernel's own seams
 * (`openPathBenches`), each its real code with its I/O answered in process. The rules' warm-up
 * and timed counts (500 and 2,000; a self-test's scaled share), one component after another;
 * setup and teardown are not timed.
 */
async function pathBenchmarks(warmup: number, count: number) {
  const path: Partial<Record<PathComponent, number[]>> = {};
  const missing: Partial<Record<PathComponent, string>> = {};
  const kernel = await openPathBenches();
  try {
    for (const component of inventoryComponents()) {
      const bench =
        component === "frame-coding"
          ? async (index: number) => frameCodingSample(index)
          : (index: number) => kernel[component].sample(index);
      for (let i = 0; i < warmup; i++) await bench(i);
      const samples: number[] = [];
      for (let i = 0; i < count; i++) samples.push(await bench(i));
      path[component] = samples;
    }
  } finally {
    for (const bench of Object.values(kernel)) await bench.close();
  }
  return { path, missing };
}

/**
 * One lane-start-shaped sample through the guard, the path a lane start takes: the kernel's own
 * `startExtensionSandbox` (the guard's Engine and image checks, the launch and the attach, then
 * the RPC socket's credential handshake) with the runtime image and a probe extension, then the
 * `initialize` request and its reply. Closing the lane and removing its container is not timed.
 */
async function laneStartSample(probe: Extract<ProbeRequest, { op: "lane-start" }>) {
  const started = performance.now();
  const sandbox = await startExtensionSandbox({
    engineUrl: probe.engineUrl,
    image: probe.image,
    packageRoot: probe.packageRoot,
    packageFiles: new Map(Object.entries(probe.packageFiles)),
    stagingDir: probe.stagingDir,
    sandboxId: randomUUID(),
    laneClass: "standard",
    priority: "demand",
  });
  // as a lane does: the child's reason for a failed initialize is kept (#2245)
  const rpc = new IsolatedRpcPeer(sandbox.output, sandbox.input, {
    lease: "grant",
    acceptErrorDetail: true,
  });
  try {
    await rpc
      .call(
        "initialize",
        { entry: probe.entry, nonce: randomUUID(), mode: "registration" },
        { timeoutMs: 30_000 },
      )
      .catch((error: unknown) => {
        const detail = childErrorDetail(error);
        throw new Error(
          `The lane start probe's initialize failed (${(error as { code?: string }).code ?? String(error)})${detail ? `: ${detail}` : ""}`,
        );
      });
    return performance.now() - started;
  } finally {
    rpc.close();
    await sandbox.close();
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
    case "connected":
      await ipcPeer;
      return null;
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
      return pathBenchmarks(message.warmup, message.samples);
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
