import { spawn } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { networkInterfaces } from "node:os";

const USER = 10001;
const MEMORY = 192 * 1024 * 1024;
const SCRATCH = 16 * 1024 * 1024;
const WORKER = "/app/dist/extensions/isolated/child.js";
/** The most worker stderr forwarded while it starts: its start failure summary fits easily. */
const START_STDERR_BYTES = 4096;
/** The most characters of observed values a failed check reports. */
const OBSERVED_CHARS = 240;

const read = (path) => readFileSync(path, "utf8").trim();

/** A file several checks share, read under the name of the first check that needs it. */
function readFor(name, path) {
  try {
    return read(path);
  } catch (error) {
    throw new IsolationCheckError(name, `read failed: ${error?.code ?? "error"}`);
  }
}

/**
 * A failed control, named with what the sandbox observed: sandbox-local facts only (ids, limits,
 * mount flags, counts), never a path or value from outside the sandbox.
 */
class IsolationCheckError extends Error {
  constructor(check, observed) {
    super(check);
    this.check = check;
    this.observed = observed;
  }
}

/** Runs one named check; a read that throws fails the check with its error code. */
function check(name, verify) {
  let result;
  try {
    result = verify();
  } catch (error) {
    if (error instanceof IsolationCheckError) throw error;
    throw new IsolationCheckError(name, `read failed: ${error?.code ?? "error"}`);
  }
  if (!result.ok) throw new IsolationCheckError(name, result.observed);
}

const statusLine = (status, field) =>
  new RegExp(`^${field}:\\s+(.*)$`, "m").exec(status)?.[1]?.trim() ?? "absent";
const limitLine = (limits, name) =>
  new RegExp(`^${name}\\s+(\\S+)\\s+(\\S+)`, "m").exec(limits)?.slice(1).join("/") ?? "absent";

function verifySandbox() {
  check("user_namespace", () => {
    const identity = read("/proc/self/uid_map")
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number));
    const mapping = identity.find(([guest, , count]) => guest <= USER && USER < guest + count);
    return {
      ok: process.pid === 1 && process.getuid() === USER && mapping && mapping[0] !== mapping[1],
      observed: `pid=${process.pid} uid=${process.getuid()} remapped=${Boolean(mapping && mapping[0] !== mapping[1])}`,
    };
  });

  const status = readFor("capabilities", "/proc/self/status");
  check("capabilities", () => ({
    ok: /^CapEff:\s+0+$/m.test(status) && /^CapBnd:\s+0+$/m.test(status),
    observed: `CapEff=${statusLine(status, "CapEff")} CapBnd=${statusLine(status, "CapBnd")}`,
  }));
  check("no_new_privs_seccomp", () => ({
    ok: /^NoNewPrivs:\s+1$/m.test(status) && /^Seccomp:\s+2$/m.test(status),
    observed: `NoNewPrivs=${statusLine(status, "NoNewPrivs")} Seccomp=${statusLine(status, "Seccomp")}`,
  }));
  check("network", () => {
    const external = Object.values(networkInterfaces())
      .flat()
      .filter((info) => !info.internal);
    return { ok: external.length === 0, observed: `external addresses=${external.length}` };
  });

  const mountOptions = new Map(
    readFor("read_only_mounts", "/proc/self/mountinfo")
      .split("\n")
      .map((line) => {
        const fields = line.split(" ");
        return [fields[4], fields[5]?.split(",") ?? []];
      }),
  );
  const flags = (point) => mountOptions.get(point)?.join(",") ?? "absent";
  check("read_only_mounts", () => ({
    ok: mountOptions.get("/")?.includes("ro") && mountOptions.get("/app/extension")?.includes("ro"),
    observed: `/=${flags("/")} /app/extension=${flags("/app/extension")}`,
  }));
  check("tmp_mount", () => {
    const fs = statfsSync("/tmp");
    return {
      ok:
        ["noexec", "nosuid", "nodev"].every((flag) => mountOptions.get("/tmp")?.includes(flag)) &&
        fs.type === 0x01021994 &&
        fs.bsize * fs.blocks <= SCRATCH,
      observed: `flags=${flags("/tmp")} type=0x${fs.type.toString(16)} bytes=${fs.bsize * fs.blocks}`,
    };
  });

  check("memory_limit", () => {
    const max = read("/sys/fs/cgroup/memory.max");
    const swap = read("/sys/fs/cgroup/memory.swap.max");
    const bytes = Number(max);
    return {
      ok: bytes > 0 && bytes <= MEMORY && swap === "0",
      observed: `memory.max=${max} memory.swap.max=${swap}`,
    };
  });
  check("process_limit", () => {
    const max = read("/sys/fs/cgroup/pids.max");
    const processes = Number(max);
    return { ok: processes > 1 && processes <= 32, observed: `pids.max=${max}` };
  });
  check("cpu_limit", () => {
    const raw = read("/sys/fs/cgroup/cpu.max");
    const [quota, period] = raw.split(/\s+/).map(Number);
    return { ok: quota > 0 && period > 0 && quota * 2 <= period, observed: `cpu.max=${raw}` };
  });
  const limits = readFor("open_files", "/proc/self/limits");
  check("open_files", () => ({
    ok: /^Max open files\s+128\s+128\s+files\s*$/m.test(limits),
    observed: `nofile=${limitLine(limits, "Max open files")}`,
  }));
  check("core_size", () => ({
    ok: /^Max core file size\s+0\s+0\s+bytes\s*$/m.test(limits),
    observed: `core=${limitLine(limits, "Max core file size")}`,
  }));
}

/**
 * Forwards the worker's stderr until it is ready, bounded: the worker writes its start failure
 * summary there before it answers. Its first protocol output (the answer to `initialize`) ends
 * forwarding after the current poll phase, so stderr written before that answer still passes;
 * everything later, when calls may carry org data, is drained unread.
 */
function forwardStartErr(child) {
  let left = START_STDERR_BYTES;
  let open = true;
  child.stderr.on("data", (chunk) => {
    if (!open || left <= 0) return;
    const part = chunk.subarray(0, left);
    left -= part.length;
    process.stderr.write(part);
  });
  // Observe only. The original pipe forwards every byte of the first chunk and later chunks.
  child.stdout.once("data", () => {
    setImmediate(() => {
      open = false;
    });
  });
}

function supervise() {
  verifySandbox();
  const child = spawn(process.execPath, [WORKER], {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  forwardStartErr(child);
  // PID 1 exits on transport loss, so a child cannot keep its namespace alive by ignoring EOF.
  const stop = (code) => {
    child.kill("SIGKILL");
    process.exit(code);
  };
  process.on("SIGTERM", () => stop(1));
  process.on("SIGINT", () => stop(1));
  process.stdin.on("end", () => stop(0));
  process.stdin.on("error", () => stop(1));
  process.stdout.on("error", () => stop(1));
  process.stderr.on("error", () => stop(1));
  child.on("error", () => stop(1));
  child.on("close", (code) => stop(code ?? 1));
  child.stdin.on("error", () => stop(1));
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout, { end: false });
}

try {
  supervise();
} catch (error) {
  const detail =
    error instanceof IsolationCheckError
      ? `: ${error.check}${error.observed ? ` (${String(error.observed).slice(0, OBSERVED_CHARS)})` : ""}`
      : `: ${error?.name ?? "error"} before the worker started`;
  process.stderr.write(
    `The extension sandbox failed its mandatory Linux isolation check${detail}.\n`,
  );
  process.exitCode = 78;
}
