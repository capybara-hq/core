import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  DEVICE_SERVICE_ID_RE,
  DEVICE_SERVICE_SOCKET_ENV,
  DEVICE_SERVICE_STATE_ENV,
  type DeviceProvider,
  type DeviceServiceSpec,
  type DeviceServiceStatus,
  type DeviceStream,
  defineExtension,
  deviceServiceFilesDigest,
  encodeServiceMessage,
  type OperationRules,
  ProjectPathRefusedError,
  platformOnly,
  SandboxGoneError,
  type SandboxHandle,
  type SandboxLimits,
  ServiceMessageDecoder,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import { z } from "zod";
import { createDeviceFakeV2, type DeviceFakeV2Options } from "./v2.js";

/** Platform-only: device-provider@2 calls carry no org config (spec §5.3). */
const Deployment = platformOnly(
  z.object({
    root: z.string().min(1),
    fixturePathOnly: z.boolean().optional(),
    list: z.boolean().optional(),
    refusePaths: z.array(z.string()).optional(),
  }),
);

/** Whether `path` is one of `refused` or below one (device paths, compared normalized). */
function isRefused(refused: string[] | undefined, path: string): boolean {
  const p = posix.normalize(path);
  return (refused ?? []).some((r) => {
    const n = posix.normalize(r).replace(/\/+$/, "");
    return p === n || p.startsWith(`${n}/`);
  });
}

/** What `device-fake` reports as its description. */
export const DEFAULT_DESCRIPTION = "Test device (a local directory, no isolation)";

/** A stand-in for a provider setting in the refusal's message (see the file header). */
export const FAKE_REFUSAL_SECRET = "fake-secret-0c1d2e";

/** How the fake applies new limits (see the file header). */
export interface FakeSandboxOptions {
  /** What `report` describes the device as (default: {@link DEFAULT_DESCRIPTION}). */
  description?: string;

  /** Gives the provider a `list` and a `scan` (see the file header). */
  list?: boolean;
  /** Both command paths may use only the fixture's bin directory, never host PATH. */
  fixturePathOnly?: boolean;
  /** `list` refuses these device paths and everything below them (`ProjectPathRefusedError`, "Refused by the test provider"). */
  refusePaths?: string[];
  /** Gives the provider the device service methods (default true; see the file header). */
  services?: boolean;
  egressAllowlist?: boolean;
  upstream?: Pick<DeviceFakeV2Options, "hostsOverride" | "privateLoopbackPort">;
}
/** One line of `root/limits.log`: the limits an operation got. */
export interface FakeSandboxLimitsEntry {
  op: "create-fs" | "create" | "update";
  /** The file system id (`create-fs`) or the instance id. */
  id: string;
  limits: SandboxLimits;
  rules?: OperationRules;
  /** The fence token a `create` or `update` got (absent: none given). */
  fence?: number;
}

/** Every limits `create-fs`, `create` and `update` got, oldest first. */
export async function readFakeSandboxLimits(root: string): Promise<FakeSandboxLimitsEntry[]> {
  const text = await readFile(join(root, "limits.log"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as FakeSandboxLimitsEntry);
}

/**
 * How the fake's device services treat files (`root/service-mode.json`, read at each call;
 * absent: the default, a provider that reports and rolls). `digest: false`: statuses carry no
 * `filesDigest` (an older provider) and a running service is kept whatever files are asked for;
 * `roll: false`: the digest is reported but a running service on other files is kept (a broken
 * provider).
 */
export interface FakeServiceMode {
  /** Use root as a temporary device home with separate code and state. */
  localDeviceId?: string;
  digest?: boolean;
  roll?: boolean;
}

/** Sets {@link FakeServiceMode} for the next service calls. */
export async function setFakeServiceMode(root: string, mode: FakeServiceMode): Promise<void> {
  await writeFile(join(root, "service-mode.json"), JSON.stringify(mode));
}

async function readServiceMode(root: string): Promise<FakeServiceMode> {
  const text = await readFile(join(root, "service-mode.json"), "utf8").catch(() => "{}");
  return JSON.parse(text) as FakeServiceMode;
}

/** 慢操作的延迟（毫秒），写在 `root/delays.json`。 */
export interface FakeSandboxDelays {
  create?: number;
  resume?: number;
  suspend?: number;
  destroy?: number;
  /** Held before the command starts (inside `exec`, so the caller's lease is held meanwhile). */
  exec?: number;
  /** Held inside `update` (only with an `updateMode`). */
  update?: number;
  /** Held inside `stat`, before the path is looked at. */
  stat?: number;
}

/** create 时记下的参数（`root/instances/<id>/meta.json`）。 */
export interface FakeSandboxMeta {
  name: string;
  /** null when `create` got no image. */
  image: string | null;
  /** The id of the file system the instance mounts. */
  fileSystem: string;
  limits: SandboxLimits;
  /** The highest fence token the instance applied (seeded by `create`, raised by `update`). */
  fence?: number;
}

const instanceDir = (root: string, id: string) => join(root, "instances", id);
const fileSystemDir = (root: string, id: string) => join(root, "filesystems", id);

/** Ids of the file systems that exist under `root`. */
export async function fakeFileSystems(root: string): Promise<string[]> {
  return (await readdir(join(root, "filesystems")).catch(() => [] as string[])).sort();
}

/**
 * The host directory of `/workspace` of an instance (its file system's `workspace`), for tests
 * that read files directly. Throws when the instance is missing.
 */
export function fakeWorkspaceDir(root: string, instanceId: string): string {
  const meta = JSON.parse(
    readFileSync(join(instanceDir(root, instanceId), "meta.json"), "utf8"),
  ) as FakeSandboxMeta;
  return join(fileSystemDir(root, meta.fileSystem), "workspace");
}

/**
 * The host directory of a device service's state (its files, its only write root): in the
 * instance's file system, outside `workspace`. Throws when the instance is missing.
 */
export function fakeServiceStateDir(root: string, instanceId: string, name: string): string {
  const meta = JSON.parse(
    readFileSync(join(instanceDir(root, instanceId), "meta.json"), "utf8"),
  ) as FakeSandboxMeta;
  return join(fileSystemDir(root, meta.fileSystem), ".svc", name);
}

/** How many device service processes the fake has started under `root` (all instances). */
export async function fakeServiceStarts(root: string): Promise<number> {
  return (await readFakeSandboxOps(root)).filter((l) => l[0] === "service-start").length;
}

/** Whether the named service of the instance has a running record and its process lives. */
export async function fakeServiceRunning(
  root: string,
  instanceId: string,
  name: string,
): Promise<boolean> {
  const rec = await readServiceRecord(root, instanceId, name);
  return rec !== null && alive(rec.pid);
}

interface ServiceRecord {
  pid: number;
  startedAt: string;
  /** The digest of the files it was started from ({@link deviceServiceFilesDigest}). */
  filesDigest?: string;
}

const serviceRecordPath = (root: string, id: string, name: string) =>
  join(instanceDir(root, id), "services", `${name}.json`);

async function readServiceRecord(
  root: string,
  id: string,
  name: string,
): Promise<ServiceRecord | null> {
  const text = await readFile(serviceRecordPath(root, id, name), "utf8").catch(() => null);
  return text === null ? null : (JSON.parse(text) as ServiceRecord);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The service's socket: a short hashed path, so it fits the 104-byte limit of macOS. */
function serviceSocket(root: string, id: string, name: string): string {
  const hash = createHash("sha256").update(`${root}\0${id}\0${name}`).digest("hex").slice(0, 16);
  return join(tmpdir(), `cap-svc-${hash}.sock`);
}

/** Kills a service's process group and drops its record and socket. */
async function killService(root: string, id: string, name: string): Promise<void> {
  const rec = await readServiceRecord(root, id, name);
  if (rec !== null) {
    try {
      process.kill(-rec.pid, "SIGKILL");
    } catch {
      // already exited
    }
  }
  await rm(serviceRecordPath(root, id, name), { force: true });
  await rm(serviceSocket(root, id, name), { force: true });
}

/** Kills every device service of the instance (suspend, destroy). */
async function killServices(root: string, id: string): Promise<void> {
  const names = await readdir(join(instanceDir(root, id), "services")).catch(() => [] as string[]);
  for (const n of names) if (n.endsWith(".json")) await killService(root, id, n.slice(0, -5));
}

/** Connects to a unix socket; rejects on error or abort. */
function connectSocket(path: string, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError(signal));
      return;
    }
    const sock = createConnection(path);
    const onAbort = () => {
      sock.destroy();
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    sock.once("connect", () => {
      signal.removeEventListener("abort", onAbort);
      resolve(sock);
    });
    sock.once("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      reject(err);
    });
  });
}

/**
 * Rules observed by running-service refreshes, in dispatch order. A refresh may still be appending
 * its line while a test reads: only lines ended by their newline are complete, so a partial last
 * line is left for the next read.
 */
export async function readFakeServiceRules(root: string): Promise<OperationRules[]> {
  const text = await readFile(join(root, "service-rules.log"), "utf8").catch(() => "");
  const complete = text.slice(0, text.lastIndexOf("\n") + 1);
  return complete
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as OperationRules);
}

/** The device service methods of the fake (see the file header). */
function serviceSurface(
  base: DeviceProvider,
  root: string,
  binDir: string,
  requireRunning: (h: SandboxHandle) => Promise<void>,
  log: (line: string) => Promise<void>,
): Required<
  Pick<
    DeviceProvider,
    "ensureService" | "stopService" | "serviceStatus" | "serviceRequest" | "openStream"
  >
> {
  /** Starts in flight on this process, so concurrent `ensureService` calls start one process. */
  const starting = new Map<string, Promise<DeviceServiceStatus>>();
  const directories = (h: SandboxHandle, name: string, mode: FakeServiceMode) => {
    if (!mode.localDeviceId) return { stateDir: fakeServiceStateDir(root, h.id, name) };
    const dir = join(root, ".capybara", "devices", mode.localDeviceId);
    return { stateDir: join(dir, "svc", name), codeDir: join(dir, "svc-files", name) };
  };
  const running = async (h: SandboxHandle, name: string): Promise<ServiceRecord> => {
    const rec = await readServiceRecord(root, h.id, name);
    if (rec === null || !alive(rec.pid)) throw new Error(`device service ${name} is not running`);
    return rec;
  };
  const start = async (
    h: SandboxHandle,
    spec: DeviceServiceSpec,
    signal: AbortSignal,
  ): Promise<DeviceServiceStatus> => {
    const rec = await readServiceRecord(root, h.id, spec.name);
    const filesDigest = deviceServiceFilesDigest(spec.files);
    const mode = await readServiceMode(root);
    if (rec !== null && alive(rec.pid)) {
      if (rec.filesDigest === filesDigest || mode.digest === false || mode.roll === false)
        return {
          name: spec.name,
          state: "running",
          startedAt: rec.startedAt,
          ...directories(h, spec.name, mode),
          ...(mode.digest !== false &&
            rec.filesDigest !== undefined && { filesDigest: rec.filesDigest }),
        };
      // other files (an upgraded extension): the old process goes, the new files start
      await killService(root, h.id, spec.name);
      await log(`service-replace ${h.id} ${spec.name}`);
    }
    const dirs = directories(h, spec.name, mode);
    const state = dirs.stateDir;
    if (dirs.codeDir) await mkdir(state, { recursive: true });
    const inside = (rel: string) => {
      const n = posix.normalize(rel);
      if (n.startsWith("/") || n === ".." || n.startsWith("../") || n === ".")
        throw new Error(`device service file ${rel} must be a relative path inside its state`);
      return join(dirs.codeDir ?? state, n);
    };
    if (!(spec.entry in spec.files)) throw new Error(`entry ${spec.entry} is not in the files`);
    for (const [rel, data] of Object.entries(spec.files)) {
      const p = inside(rel);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, data);
    }
    const socket = serviceSocket(root, h.id, spec.name);
    await rm(socket, { force: true });
    const child = spawn(process.execPath, [inside(spec.entry), ...spec.args], {
      cwd: state,
      env: {
        ...spec.env,
        HOME: state,
        PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        [DEVICE_SERVICE_SOCKET_ENV]: socket,
        [DEVICE_SERVICE_STATE_ENV]: state,
      },
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    let exited: number | null = null;
    child.once("exit", (code) => {
      exited = code ?? -1;
    });
    const pid = child.pid;
    if (pid === undefined) throw new Error(`device service ${spec.name} did not start`);
    // ready once its socket accepts a connection; any failure (an early exit, the deadline, an
    // abort) kills the detached process group, so no orphan outlives the call
    const deadline = Date.now() + 15_000;
    try {
      for (;;) {
        if (exited !== null) throw new Error(`device service ${spec.name} exited with ${exited}`);
        const sock = await connectSocket(socket, signal).catch((err: unknown) => {
          if (signal.aborted) throw err;
          return null;
        });
        if (sock) {
          sock.destroy();
          break;
        }
        if (Date.now() > deadline)
          throw new Error(`device service ${spec.name} did not listen in time`);
        await sleep(20, signal);
      }
    } catch (err) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // already exited
      }
      await rm(socket, { force: true });
      throw err;
    }
    const startedAt = new Date().toISOString();
    await mkdir(join(instanceDir(root, h.id), "services"), { recursive: true });
    await writeFile(
      serviceRecordPath(root, h.id, spec.name),
      JSON.stringify({ pid, startedAt, filesDigest } satisfies ServiceRecord),
    );
    await log(`service-start ${h.id} ${spec.name} ${pid}`);
    return { name: spec.name, state: "running", startedAt, ...dirs, filesDigest };
  };
  /** The service's status now, without starting it. */
  const statusOf = async (h: SandboxHandle, name: string): Promise<DeviceServiceStatus> => {
    const rec = await readServiceRecord(root, h.id, name);
    const mode = await readServiceMode(root);
    const dirs = directories(h, name, mode);
    return rec !== null && alive(rec.pid)
      ? {
          name,
          state: "running",
          startedAt: rec.startedAt,
          ...dirs,
          ...(mode.digest !== false &&
            rec.filesDigest !== undefined && { filesDigest: rec.filesDigest }),
        }
      : { name, state: "stopped", startedAt: null, ...dirs };
  };
  return {
    async ensureService(h, spec, opts, signal) {
      signal.throwIfAborted();
      if (!DEVICE_SERVICE_ID_RE.test(spec.name))
        throw new Error(`invalid device service id ${spec.name}`);
      await requireRunning(h);
      await base.stat(h, { path: "/workspace", rules: opts.rules }, signal);
      if (opts?.ifRunning === true) {
        await appendFile(join(root, "service-rules.log"), `${JSON.stringify(opts.rules)}\n`);
        const status = await statusOf(h, spec.name);
        await log(`service-if-running ${h.id} ${spec.name} ${status.state}`);
        return status;
      }
      const key = `${h.id}/${spec.name}`;
      const inFlight = starting.get(key);
      if (inFlight) return inFlight;
      const p = start(h, spec, signal).finally(() => starting.delete(key));
      starting.set(key, p);
      return p;
    },

    async stopService(h, name, signal) {
      signal.throwIfAborted();
      await killService(root, h.id, name);
      await log(`service-stop ${h.id} ${name}`);
    },

    async serviceStatus(h, name, signal) {
      signal.throwIfAborted();
      return statusOf(h, name);
    },

    async serviceRequest(h, name, body, opts) {
      opts.signal.throwIfAborted();
      await running(h, name);
      const sock = await connectSocket(serviceSocket(root, h.id, name), opts.signal);
      return new Promise<Uint8Array>((resolve, reject) => {
        const decoder = new ServiceMessageDecoder();
        let done = false;
        const finish = (err: unknown, value?: Uint8Array) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          opts.signal.removeEventListener("abort", onAbort);
          sock.destroy();
          if (err) reject(err);
          else resolve(value as Uint8Array);
        };
        const timer = setTimeout(
          () => finish(new Error(`device service ${name} did not answer in time`)),
          opts.timeoutMs,
        );
        const onAbort = () => finish(abortError(opts.signal));
        opts.signal.addEventListener("abort", onAbort, { once: true });
        sock.on("data", (chunk: Buffer) => {
          try {
            const [first] = decoder.push(chunk);
            if (first) finish(null, first);
          } catch (err) {
            finish(err);
          }
        });
        sock.on("error", (err) => finish(err));
        sock.on("close", () => finish(new Error(`device service ${name} closed without answer`)));
        sock.write(encodeServiceMessage(new TextEncoder().encode('{"kind":"request"}')));
        sock.write(encodeServiceMessage(body));
      });
    },

    async openStream(h, target, signal) {
      signal.throwIfAborted();
      await running(h, target.service);
      const sock = await connectSocket(serviceSocket(root, h.id, target.service), signal);
      sock.write(encodeServiceMessage(new TextEncoder().encode('{"kind":"stream"}')));
      const decoder = new ServiceMessageDecoder();
      const queue: Uint8Array[] = [];
      const waiting: ((r: IteratorResult<Uint8Array>) => void)[] = [];
      let ended = false;
      let closeReason: string | null = null;
      let resolveClosed!: (v: { reason: string }) => void;
      const closed = new Promise<{ reason: string }>((r) => {
        resolveClosed = r;
      });
      const end = (reason: string) => {
        if (ended) return;
        ended = true;
        closeReason ??= reason;
        for (const w of waiting.splice(0)) w({ value: undefined, done: true });
        resolveClosed({ reason: closeReason });
      };
      sock.on("data", (chunk: Buffer) => {
        let msgs: Uint8Array[];
        try {
          msgs = decoder.push(chunk);
        } catch {
          sock.destroy();
          return;
        }
        for (const m of msgs) {
          const w = waiting.shift();
          if (w) w({ value: m, done: false });
          else queue.push(m);
        }
      });
      sock.on("error", () => {});
      sock.on("close", () => end("closed by the service"));
      const stream: DeviceStream = {
        send: (message) =>
          new Promise<void>((resolve, reject) => {
            if (ended) {
              reject(new Error("device stream is closed"));
              return;
            }
            sock.write(encodeServiceMessage(message), (err) => (err ? reject(err) : resolve()));
          }),
        messages: {
          [Symbol.asyncIterator]: () => ({
            next: () => {
              const m = queue.shift();
              if (m) return Promise.resolve({ value: m, done: false });
              if (ended) return Promise.resolve({ value: undefined, done: true });
              return new Promise((r) => waiting.push(r));
            },
          }),
        },
        close: (reason) => {
          closeReason ??= reason ?? "closed";
          sock.destroy();
          end(closeReason);
        },
        closed,
      };
      return stream;
    },
  };
}

/** Simulates the provider losing a file system (a later `create` throws `FileSystemGoneError`). */
export async function removeFakeFileSystem(root: string, fsId: string): Promise<void> {
  await rm(fileSystemDir(root, fsId), { recursive: true, force: true });
}

/** The shim in `root/bin` (see the file header). */
const SHIMS: Record<string, string> = {
  timeout: `#!/usr/bin/env node
const { spawn, execFileSync } = process.getBuiltinModule("node:child_process");
const { constants } = process.getBuiltinModule("node:os");
let argv = process.argv.slice(2);
let signal = "SIGTERM";
for (;;) {
  if (argv[0] === "-s") {
    signal = argv[1] ?? "";
    argv = argv.slice(2);
  } else if (argv[0]?.startsWith("--signal=")) {
    signal = argv[0].slice(9);
    argv = argv.slice(1);
  } else break;
}
if (/^[0-9]+$/.test(signal)) {
  signal = Object.keys(constants.signals).find((k) => constants.signals[k] === Number(signal)) ?? "";
} else if (!signal.startsWith("SIG")) signal = "SIG" + signal;
const m = /^([0-9]*\\.?[0-9]+)([smhd]?)$/.exec(argv[0] ?? "");
if (!(signal in constants.signals) || !m || argv.length < 2) {
  process.stderr.write("usage: timeout [-s SIGNAL] DURATION COMMAND [ARG]...\\n");
  process.exit(125);
}
const ms = Number(m[1]) * { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]] * 1000;
// Like GNU timeout (without --foreground), a termination signal it receives goes on to its command
// and to its whole process group, so a signal to the shim also ends what the command started.
// Installed before the spawn:
// a signal that arrives first ends the shim before it starts anything.
let child;
let passedOn = false;
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(s, () => {
    if (child === undefined) process.exit(128 + constants.signals[s]);
    // the group signal reaches this shim too: pass it on once
    if (passedOn) return;
    passedOn = true;
    try {
      child.kill(s);
    } catch {}
    try {
      process.kill(0, s);
    } catch {}
  });
}
// not detached: the command stays in this process group
child = spawn(argv[1], argv.slice(2), { stdio: "inherit" });
let timedOut = false;
child.on("error", (e) => {
  process.stderr.write("timeout: failed to run command " + argv[1] + ": " + e.message + "\\n");
  process.exit(e.code === "ENOENT" ? 127 : 126);
});
/** The command and every process below it. */
function tree(root) {
  const ps = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  const kids = new Map();
  for (const line of ps.split("\\n")) {
    const [pid, ppid] = line.trim().split(/\\s+/).map(Number);
    if (!pid) continue;
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  const out = [root];
  for (let i = 0; i < out.length; i++) out.push(...(kids.get(out[i]) ?? []));
  return out;
}
const timer = ms > 0 ? setTimeout(() => {
  timedOut = true;
  for (const pid of tree(child.pid).reverse()) {
    try {
      process.kill(pid, signal);
    } catch {}
  }
  // GNU timeout signals its own group too: with KILL it dies itself, so the caller sees 137
  if (signal === "SIGKILL") process.exit(128 + constants.signals.SIGKILL);
}, ms) : undefined;
child.on("exit", (code, sig) => {
  if (timer) clearTimeout(timer);
  if (timedOut) process.exit(124);
  process.exit(code ?? 128 + (constants.signals[sig] ?? 0));
});
`,
};

/**
 * Writes the shims into `dir` (each through a rename, so a replica sharing the root never runs a
 * half-written one).
 */
function writeShims(dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, source] of Object.entries(SHIMS)) {
    const tmp = join(dir, `.${name}.${process.pid}.${randomUUID().slice(0, 8)}`);
    writeFileSync(tmp, source, { mode: 0o755 });
    renameSync(tmp, join(dir, name));
  }
}

/** 读 `ops.log`：每行拆成 `[op, id, ...rest]`。 */
export async function readFakeSandboxOps(root: string): Promise<string[][]> {
  const text = await readFile(join(root, "ops.log"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => l.split(" "));
}

/** 设置慢操作延迟。 */
export async function setFakeSandboxDelays(root: string, d: FakeSandboxDelays): Promise<void> {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "delays.json"), JSON.stringify(d));
}

/**
 * While `on`, a new file system gets the id `fs-<name>` (as sandbox-docker's volumes), so one made
 * again after a reset has the id of the destroyed one; off: random ids (the default).
 */
export async function setFakeFileSystemIdsByName(root: string, on: boolean): Promise<void> {
  await mkdir(root, { recursive: true });
  const flag = join(root, "fs-ids-by-name");
  if (on) await writeFile(flag, "");
  else await rm(flag, { force: true });
}

/**
 * A network failure every provider method throws while set: `code` as node's `net` sets it
 * (`ECONNREFUSED`, `ECONNRESET`, ...); `wrap: "fetch"` wraps it as `fetch` does
 * (`TypeError: fetch failed` with the socket error as `cause`).
 */
export interface FakeSandboxFault {
  code: string;
  syscall?: string;
  wrap?: "fetch";
}

/** Sets the network failure every provider method throws; `null` clears it. */
export async function setFakeSandboxFault(
  root: string,
  fault: FakeSandboxFault | null,
): Promise<void> {
  await mkdir(root, { recursive: true });
  if (fault === null) await rm(join(root, "fault.json"), { force: true });
  else await writeFile(join(root, "fault.json"), JSON.stringify(fault));
}

/** Makes the fake refuse the open public network, as a provider set to `refuseOpenNetwork: true` does (or stop). */
export async function setFakeSandboxRefuseOpenEgress(root: string, on: boolean): Promise<void> {
  await mkdir(root, { recursive: true });
  if (on) await writeFile(join(root, "refuse-open-egress"), "");
  else await rm(join(root, "refuse-open-egress"), { force: true });
}

/** The error of a fault, shaped like node's socket errors. */
function faultError(f: FakeSandboxFault): Error {
  const syscall = f.syscall ?? (f.code === "ECONNRESET" ? "read" : "connect");
  const socket = Object.assign(
    new Error(syscall === "connect" ? `connect ${f.code} 127.0.0.1:2375` : `${syscall} ${f.code}`),
    { code: f.code, syscall, address: "127.0.0.1", port: 2375 },
  );
  return f.wrap === "fetch" ? new TypeError("fetch failed", { cause: socket }) : socket;
}

/** `provider` whose every method first throws the fault set in `root/fault.json`, if any. */
function withFaults(root: string, provider: DeviceProvider): DeviceProvider {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(provider)) {
    out[key] =
      typeof value === "function"
        ? async (...args: unknown[]) => {
            const raw = await readFile(join(root, "fault.json"), "utf8").catch(() => null);
            if (raw !== null) throw faultError(JSON.parse(raw) as FakeSandboxFault);
            return (value as (...a: unknown[]) => unknown).apply(provider, args);
          }
        : value;
  }
  return out as unknown as DeviceProvider;
}

export async function fakeSandboxRunningTags(root: string, id: string): Promise<string[]> {
  const dir = join(instanceDir(root, id), "tags");
  const tags: string[] = [];
  for (const file of await readdir(dir).catch(() => [])) {
    if (!file.endsWith(".json")) continue;
    const record = JSON.parse(await readFile(join(dir, file), "utf8"));
    if (record.state === "running") tags.push(file.slice(0, -5));
  }
  return tags;
}
/** 模拟提供方那边的实例被删（之后 resume 返回 `gone`）。 */
export async function removeFakeSandbox(root: string, id: string): Promise<void> {
  await rm(instanceDir(root, id), { recursive: true, force: true });
}

/** 实例的状态；不存在为 null。 */
export async function fakeSandboxState(
  root: string,
  id: string,
): Promise<"running" | "suspended" | null> {
  const s = await readFile(join(instanceDir(root, id), "state"), "utf8").catch(() => null);
  return s === "running" || s === "suspended" ? s : null;
}

/** 实例 create 时收到的参数；不存在为 null。 */
export async function fakeSandboxMeta(root: string, id: string): Promise<FakeSandboxMeta | null> {
  const s = await readFile(join(instanceDir(root, id), "meta.json"), "utf8").catch(() => null);
  return s === null ? null : (JSON.parse(s) as FakeSandboxMeta);
}
function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("aborted");
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal.aborted) throw abortError(signal);
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
export function createFakeSandbox(
  rootDir: string,
  options: FakeSandboxOptions = {},
): DeviceProvider {
  // 用真实路径（macOS 的临时目录经符号链接），pwd 等输出才能换回沙箱路径
  mkdirSync(rootDir, { recursive: true });
  const root = realpathSync(rootDir);
  const binDir = join(root, "bin");
  writeShims(binDir);
  const log = (line: string) => appendFile(join(root, "ops.log"), `${line}\n`);
  const logLimits = (e: FakeSandboxLimitsEntry) =>
    appendFile(join(root, "limits.log"), `${JSON.stringify(e)}\n`);
  const delay = async (op: keyof FakeSandboxDelays, signal: AbortSignal) => {
    const raw = await readFile(join(root, "delays.json"), "utf8").catch(() => "{}");
    await sleep((JSON.parse(raw) as FakeSandboxDelays)[op] ?? 0, signal);
  };
  /** Where `/workspace`, `/skills` and `/tmp` of the instance live on the host. */
  const mounts = async (h: SandboxHandle): Promise<Record<string, string>> => {
    const meta = await fakeSandboxMeta(root, h.id);
    if (meta === null) throw new SandboxGoneError(`fake sandbox ${h.id} is gone`);
    const fs = fileSystemDir(root, meta.fileSystem);
    return {
      "/workspace": join(fs, "workspace"),
      "/skills": join(fs, "skills"),
      "/tmp": join(instanceDir(root, h.id), "tmp"),
    };
  };

  const requireRunning = async (h: SandboxHandle) => {
    if ((await fakeSandboxState(root, h.id)) !== "running")
      throw new SandboxGoneError("Instance not running");
  };
  const real = async (h: SandboxHandle, path: string) => {
    if (validateSandboxPathShape(path).length) throw new Error("Invalid path");
    const dirs = await mounts(h);
    for (const [key, value] of Object.entries(dirs))
      if (path === key || path.startsWith(`${key}/`)) return join(value, path.slice(key.length));
    return join(instanceDir(root, h.id), "machine", path.slice(1));
  };
  const base = createDeviceFakeV2({
    root,
    description: options.description ?? DEFAULT_DESCRIPTION,
    ...options.upstream,
  });
  const command = <T extends { env?: Record<string, string> }>(args: T) =>
    options.fixturePathOnly ? { ...args, env: { ...args.env, PATH: binDir } } : args;
  const provider: DeviceProvider = {
    ...base,
    declarations: { ...base.declarations, egressAllowlist: options.egressAllowlist ?? true },
    async report(device, signal) {
      const report = await base.report(device, signal);
      const revision = await readFile(join(root, "report-revision"), "utf8").catch(() => null);
      return revision === null ? report : { ...report, revision };
    },
    async createFileSystem(args) {
      await delay("create", args.signal);
      const fs = await base.createFileSystem(args);
      await logLimits({ op: "create-fs", id: fs.id, limits: args.limits });
      await log(`create-fs ${fs.id} ${args.name}`);
      return fs;
    },
    async create(args) {
      await delay("create", args.signal);
      if (args.rules.publicNetwork === "open" && existsSync(join(root, "refuse-open-egress")))
        throw new Error(`Open network refused ${FAKE_REFUSAL_SECRET}`);
      const h = await base.create(args);
      await logLimits({
        op: "create",
        id: h.id,
        limits: args.limits,
        rules: args.rules,
        fence: args.fence.token,
      });
      await log(`create ${h.id} ${args.name} ${args.fileSystem.id}`);
      return h;
    },
    async resume(h, args, signal) {
      await delay("resume", signal);
      const result = await base.resume(h, args, signal);
      await log(`resume ${h.id} ${result}`);
      return result;
    },
    async suspend(h, signal) {
      await delay("suspend", signal);
      await base.suspend(h, signal);
      await killServices(root, h.id);
      await log(`suspend ${h.id}`);
    },
    async destroy(h, signal, fence) {
      await delay("destroy", signal);
      const meta = await fakeSandboxMeta(root, h.id);
      if (meta && (!fence || fence.token >= (meta.fence ?? 0))) await killServices(root, h.id);
      await base.destroy(h, signal, fence);
      await log(`destroy ${h.id}`);
    },
    async destroyFileSystem(fs, signal) {
      await delay("destroy", signal);
      await base.destroyFileSystem(fs, signal);
      await log(`destroy-fs ${fs.id}`);
    },
    async exec(h, args, signal) {
      await delay("exec", signal);
      await log(`exec ${h.id} ${args.tag}`);
      return base.exec(h, command(args), signal);
    },
    async startBackground(h, args, signal) {
      await log(`bg-start ${h.id} ${args.tag}`);
      return base.startBackground(h, command(args), signal);
    },
    async stat(h, args, signal) {
      await delay("stat", signal);
      await log(`stat ${h.id}`);
      return base.stat(h, args, signal);
    },
  };
  if (options.list === true) {
    provider.list = async (h, path, opts) => {
      opts.signal.throwIfAborted();
      await requireRunning(h);
      if (isRefused(options.refusePaths, path)) {
        throw new ProjectPathRefusedError({
          en: "Refused by the test provider",
          zh: "测试提供方拒绝了这个目录",
        });
      }
      const p = await real(h, path);
      const s = await stat(p).catch(() => null);
      if (s === null) return null;
      if (!s.isDirectory()) throw new Error(`not a directory: ${path}`);
      const dirents = await readdir(p, { withFileTypes: true });
      const entries = await Promise.all(
        dirents.map(async (d) => ({
          name: d.name,
          // stat semantics: a link to a directory is a directory
          isDir: await stat(join(p, d.name)).then(
            (t) => t.isDirectory(),
            () => false,
          ),
        })),
      );
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return { entries: entries.slice(0, opts.limit), truncated: entries.length > opts.limit };
    };
    // offering projects takes both; the fake suggests none
    provider.scan = async (h, _base, opts) => {
      opts.signal.throwIfAborted();
      await requireRunning(h);
      return [];
    };
  }

  if (options.services !== false)
    Object.assign(provider, serviceSurface(base, root, binDir, requireRunning, log));
  return withFaults(root, provider);
}
/**
 * The extension manifest and setup of a fake device provider named `name` (deployment config
 * `{ root }`; `device-fake` and `device-fake-b` differ only in name and description).
 */
export function defineFakeDevice(
  name: string,
  description?: string,
  options: Pick<FakeSandboxOptions, "services" | "egressAllowlist"> = {},
) {
  return defineExtension(
    withFixturePurposes({
      name,
      version: "0.1.0",
      sdk: "^0.1.0-rc.0",
      provides: [DEVICE_PROVIDER_EXTENSION_POINT],
      // Uses only its deployment config and local files: no platform capability to declare
      permissions: {},
      config: { deployment: Deployment },
      setup(ctx) {
        const { root, ...config } = ctx.config as z.infer<typeof Deployment>;
        ctx.provide(
          DEVICE_PROVIDER_EXTENSION_POINT,
          createFakeSandbox(root, {
            ...(description !== undefined && { description }),
            ...(config.list !== undefined && { list: config.list }),
            ...(config.fixturePathOnly && { fixturePathOnly: true }),
            ...(config.refusePaths !== undefined && { refusePaths: config.refusePaths }),
            ...options,
          }),
        );
      },
    }),
  );
}

/** Test `device-provider@2`: deployment config `{ root }`, see the file header. */
export default defineFakeDevice("device-fake");
/** Overrides the revision `report` answers (read at each call); `null` restores the default. */
export async function setFakeReportRevision(root: string, revision: string | null): Promise<void> {
  await mkdir(root, { recursive: true });
  const file = join(root, "report-revision");
  if (revision === null) await rm(file, { force: true });
  else await writeFile(file, revision);
}
