import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execTimingsOf } from "../src/exec/exec-timing.js";
import type { MacWorkerRequest } from "../src/exec/operation-worker.js";
import { fixedRules } from "../src/rules/fixed.js";

// The spare operation worker (operation-worker.ts) on Linux, with a scripted worker process: the
// next sandboxed command takes the spare that loaded the runtime, a dead or slow spare never fails
// or holds a command, an abort is not held by it, and a discard is final.

/** How the next forked worker behaves. */
type Behaviour =
  | "normal"
  | "gate-timeout"
  | "exit-after-cancel"
  | "exit-on-init"
  | "hang-on-load"
  // ends as soon as a command takes it, before that command sends its init
  | "exit-on-take"
  // has already ended when it is handed out
  | "dead-at-fork";

const forks: FakeWorker[] = [];
const behaviours: Behaviour[] = [];

class FakeWorker extends EventEmitter {
  connected = true;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly pid = 40000 + forks.length;
  readonly received: Record<string, unknown>[] = [];
  readonly channel = { ref() {}, unref() {} };
  constructor(readonly behaviour: Behaviour) {
    super();
    if (behaviour === "dead-at-fork") {
      this.connected = false;
      this.exitCode = 1;
    }
  }
  ref() {
    if (this.behaviour !== "exit-on-take" || this.exitCode !== null) return;
    // its exit is already over when the command reaches the init
    this.connected = false;
    this.exitCode = 1;
    this.emit("exit", 1, null);
  }
  unref() {}
  private reply(value: Record<string, unknown>) {
    setImmediate(() => {
      if (this.connected) this.emit("message", value);
    });
  }
  private end(signal: NodeJS.Signals | null = null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.connected = false;
    if (signal) this.signalCode = signal;
    else this.exitCode = 0;
    setImmediate(() => this.emit("exit", this.exitCode, this.signalCode));
  }
  kill(signal: NodeJS.Signals = "SIGTERM") {
    this.end(signal);
    return true;
  }
  send(m: Record<string, unknown>, cb?: (e: Error | null) => void) {
    if (!this.connected) {
      setImmediate(() => cb?.(new Error("Channel closed")));
      return false;
    }
    this.received.push(m);
    cb?.(null);
    if (m.type === "load") {
      if (this.behaviour !== "hang-on-load") this.reply({ event: "loaded" });
    } else if (m.type === "init") {
      if (this.behaviour === "exit-on-init") this.end();
      else this.reply({ event: "ready", t: {}, proxyUrl: "http://srt:x@127.0.0.1:1" });
    } else if (m.type === "wrap") this.reply({ event: "wrapped", script: m.script });
    else if (m.type === "prepare") {
      this.reply({ event: "launched", pid: this.pid + 1000, token: "t", launchedAtMs: Date.now() });
    } else if (m.type === "cancel" && this.behaviour === "exit-after-cancel") {
      this.reply({ event: "cancelled", ok: true });
      setImmediate(() => this.end());
    } else if (m.type === "execute") {
      if (this.behaviour === "gate-timeout") {
        this.reply({ event: "process-exit", code: null, timedOut: true });
        this.reply({ event: "completed", code: null, timedOut: true });
        return true;
      }
      this.reply({ event: "started", token: m.token });
      if (this.behaviour === "exit-after-cancel") return true;
      this.reply({ event: "process-exit", code: 0 });
      this.reply({ event: "completed", code: 0, network: { asks: [], privateAccess: [] } });
    } else if (m.type === "release") this.reply({ event: "released" });
    else if (m.type === "stop") this.end();
    return true;
  }
}

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  fork: () => {
    const w = new FakeWorker(behaviours.shift() ?? "normal");
    forks.push(w);
    return w;
  },
}));
vi.mock("../src/exec/runtime-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/exec/runtime-source.js")>()),
  acquireSealedRuntime: async () => ({
    entry: "/sealed/runtime/index.js",
    stagedFile: () => undefined,
    release: () => {},
  }),
}));

const { discardSpareWorker, spareWorkerLoaded, startMacOperationWorker, SPARE_LOAD_WAIT_MS } =
  await import("../src/exec/operation-worker.js");

const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
let root = "";
let state = "";
let home = "";
let ops = 0;

beforeAll(async () => {
  Object.defineProperty(process, "platform", { value: "linux" });
  root = await realpath(await mkdtemp(join(tmpdir(), "cap-spare-")));
  state = join(root, "state");
  home = join(root, "home");
  for (const d of [state, home, join(root, "tmp")]) await mkdir(d, { mode: 0o700 });
});
afterAll(async () => {
  Object.defineProperty(process, "platform", platform);
  if (root) await rm(root, { recursive: true, force: true });
});
beforeEach(() => {
  forks.length = 0;
  behaviours.length = 0;
});
// a command's end may start a spare: wait for it to stop touching the state directory, so the
// next test and the directory's removal never race it
afterEach(async () => {
  await discardSpareWorker();
});

const request = (over: Partial<MacWorkerRequest> = {}): MacWorkerRequest => ({
  kind: "exec",
  tag: `op-${++ops}`,
  deviceId: "d",
  admitBeforeMs: Date.now() + 60000,
  rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
  fixed: fixedRules({
    home,
    stateDir: state,
    connectionDir: join(state, "c"),
    otherConnectionDirs: [],
  }),
  args: { command: "true", cwd: root, timeoutMs: 10_000, maxOutputBytes: 1024 },
  stateDir: state,
  runtimeHash: "h",
  tempDir: join(root, "tmp"),
  toolHome: { home, env: {} },
  linuxNetnsPid: 4242,
  beforeLaunch: async () => {},
  onLaunch: async () => {},
  ...over,
});

const run = async (over: Partial<MacWorkerRequest> = {}, signal = AbortSignal.timeout(20_000)) =>
  (await startMacOperationWorker(request(over), signal)).completion;

/** Waits until a spare worker has been forked and asked to load the runtime. */
const spareForked = () =>
  vi.waitFor(() => {
    expect(forks.some((w) => w.received.some((m) => m.type === "load"))).toBe(true);
  });

describe("the spare operation worker (Linux)", () => {
  it("a timeout before the gate reads execute cannot report a successful start", async () => {
    behaviours.push("gate-timeout");
    const worker = await startMacOperationWorker(request(), new AbortController().signal);
    await expect(worker.ready).rejects.toThrow(/not confirmed/);
    await expect(worker.completion).rejects.toThrow(/not confirmed/);
  });
  it("a worker lost after accepting cancel supplies no completion evidence", async () => {
    behaviours.push("exit-after-cancel");
    const handle = await startMacOperationWorker(request(), new AbortController().signal);
    await handle.ready;
    await expect(handle.cancel("Stop")).rejects.toThrow(/cancellation remains pending/);
    await expect(handle.completion).rejects.toThrow(/exited/);
    await expect(handle.cancel("Retry")).rejects.toThrow(/cancellation remains pending/);
  });

  it("checks the socket generation after the final asynchronous pre-execute hook", async () => {
    const connection = new AbortController();
    await expect(
      run({
        launchSignal: connection.signal,
        beforeExecuteSend: async () => {
          connection.abort(Error("socket lost before execute"));
        },
      }),
    ).rejects.toThrow("socket lost before execute");
    const messages = forks[0]?.received.map((m) => m.type);
    expect(messages).toContain("prepare");
    expect(messages).not.toContain("execute");
  });

  it("cannot dispatch execute before the launch identity commits", async () => {
    await expect(
      run({
        onLaunch: async () => {
          expect(forks[0]?.received.map((m) => m.type)).toContain("prepare");
          expect(forks[0]?.received.map((m) => m.type)).not.toContain("execute");
          throw Error("journal unavailable");
        },
      }),
    ).rejects.toThrow("journal unavailable");
    expect(forks[0]?.received.map((m) => m.type)).not.toContain("execute");
  });

  it("the next sandboxed command takes the spare that loaded the runtime", async () => {
    const first = await run();
    expect(first.exitCode).toBe(0);
    expect(execTimingsOf(first)?.reused).toBeUndefined();
    await spareForked();
    expect(forks).toHaveLength(2);
    const second = await run({
      rules: { writeRoots: [], privateHosts: ["db.internal:5432"], publicNetwork: "open" },
    });
    expect(second.exitCode).toBe(0);
    expect(execTimingsOf(second)?.reused).toBe(true);
    // no third fork for the command: the spare got the load, then this command's own init
    const spare = forks[1] as FakeWorker;
    expect(spare.received.map((m) => m.type).slice(0, 2)).toEqual(["load", "init"]);
    const init = spare.received[1] as { privateHosts: { hosts: unknown[] }; config: unknown };
    expect(init.privateHosts.hosts).toEqual([{ name: "db.internal", port: 5432 }]);
    expect(init.config).toBeDefined();
    // and it leaves a spare for the one after
    await vi.waitFor(() => expect(forks).toHaveLength(3));
  });

  it("an outside-sandbox call never takes the spare", async () => {
    await run();
    await spareForked();
    const outside = await run({
      rules: { writeRoots: [], privateHosts: [], publicNetwork: "open", outsideSandbox: true },
    });
    expect(execTimingsOf(outside)?.reused).toBeUndefined();
    expect(forks).toHaveLength(3);
    expect((forks[1] as FakeWorker).received.map((m) => m.type)).toEqual(["load"]);
  });

  it("a spare that ended before the init: the command forks its own and runs", async () => {
    behaviours.push("normal", "exit-on-init");
    await run();
    await spareForked();
    const r = await run();
    expect(r.exitCode).toBe(0);
    expect(execTimingsOf(r)?.reused).toBeUndefined();
    expect((forks[2] as FakeWorker).received.map((m) => m.type)).toContain("execute");
  });

  it("a spare that ended before the init was sent: the command forks its own and runs", async () => {
    behaviours.push("normal", "exit-on-take");
    await run();
    await spareForked();
    const r = await run();
    expect(r.exitCode).toBe(0);
    expect(execTimingsOf(r)?.reused).toBeUndefined();
    expect((forks[1] as FakeWorker).received.map((m) => m.type)).toEqual(["load"]);
    expect((forks[2] as FakeWorker).received.map((m) => m.type)).toContain("execute");
  });

  it("a fresh worker that is already gone fails the command at once, never hangs it", async () => {
    behaviours.push("dead-at-fork");
    await expect(run({ spareWorker: () => false })).rejects.toThrow(/exited|closed/i);
  });

  it("a spare that is not ready in time is ended, and the command forks its own", async () => {
    behaviours.push("normal", "hang-on-load");
    await run();
    await spareForked();
    const started = performance.now();
    const r = await run();
    expect(r.exitCode).toBe(0);
    expect(execTimingsOf(r)?.reused).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(SPARE_LOAD_WAIT_MS + 5_000);
    expect((forks[1] as FakeWorker).signalCode).toBe("SIGKILL");
  });

  it("an abort is not held by a spare that is still loading", async () => {
    behaviours.push("normal", "hang-on-load");
    await run();
    await spareForked();
    const controller = new AbortController();
    const handle = await startMacOperationWorker(request(), controller.signal);
    controller.abort(new Error("stop"));
    await expect(handle.completion).rejects.toThrow();
    // nothing was forked for the aborted command
    expect(forks).toHaveLength(2);
  });

  it("a discard waits for a spare still starting, which leaves the state directory as it is", async () => {
    // the command's end starts a spare (staging its source in the state directory)
    await run();
    await discardSpareWorker();
    // no start is in flight any more once the discard settled
    let idle = false;
    void spareWorkerLoaded().then(() => {
      idle = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(idle).toBe(true);
    const runtimeDir = join(state, "operation-runtime");
    const settled = (await readdir(runtimeDir)).sort();
    expect(settled.filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(await spareWorkerLoaded()).toBeUndefined();
    // nothing of that start writes there any more
    await new Promise((r) => setImmediate(r));
    expect((await readdir(runtimeDir)).sort()).toEqual(settled);
    for (const w of forks.slice(1)) expect(w.exitCode !== null || w.signalCode !== null).toBe(true);
  });

  it("no spare once the backend no longer wants one, and a discard is final", async () => {
    await run({ spareWorker: () => false });
    // the warm is refused at once: only the command's own worker
    await new Promise((r) => setTimeout(r, 50));
    expect(forks).toHaveLength(1);
    // a discard while a spare starts: it is never kept, the next command forks its own
    await run();
    await discardSpareWorker();
    await new Promise((r) => setTimeout(r, 50));
    for (const w of forks.slice(2)) expect(w.exitCode !== null || w.signalCode !== null).toBe(true);
    const r = await run();
    expect(execTimingsOf(r)?.reused).toBeUndefined();
  });
});
