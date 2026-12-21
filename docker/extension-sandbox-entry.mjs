import { spawn, spawnSync } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { networkInterfaces } from "node:os";

import { fetchPackage, probeNetwork, startLinked } from "./dist/extensions/isolated/link/entry.js";

const USER = 10001;
const SCRATCH = 16 * 1024 * 1024;
const WORKER = "/app/dist/extensions/isolated/child.js";
/** The most characters of observed values a failed check reports. */
const OBSERVED_CHARS = 240;

const read = (path) => readFileSync(path, "utf8").trim();
const READ_FAILURES = new Set(["ENOENT", "EACCES", "EPERM", "EIO"]);
const readFailure = (error) =>
  `read failed: ${READ_FAILURES.has(error?.code) ? error.code : "unavailable"}`;
const scalar = (value, pattern) =>
  value === undefined ? "absent" : pattern.test(value) ? value : "invalid";
const count = (value) => scalar(value, /^(?:[0-9]{1,20}|max|unlimited)$/);

/** A file several checks share, read under the name of the first check that needs it. */
function readFor(name, path) {
  try {
    return read(path);
  } catch (error) {
    throw new IsolationCheckError(name, readFailure(error));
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
    throw new IsolationCheckError(name, readFailure(error));
  }
  if (!result.ok) throw new IsolationCheckError(name, result.observed);
}

const statusLine = (status, field) =>
  scalar(
    new RegExp(`^${field}:[ \t]+([^\n]*)$`, "m").exec(status)?.[1]?.trim(),
    /^[0-9a-f]{1,16}$/,
  );
const limitLine = (limits, name) => {
  const values = new RegExp(String.raw`^${name}[ \t]+(\S+)[ \t]+(\S+)`, "m").exec(limits);
  return values === null ? "absent" : `${count(values[1])}/${count(values[2])}`;
};

function mountOptionsOf(mountinfo) {
  return new Map(
    mountinfo.split("\n").map((line) => {
      const fields = line.split(" ");
      const separator = fields.indexOf("-", 6);
      if (!fields[4] || !fields[5] || separator < 6 || fields.length < separator + 4) {
        throw new IsolationCheckError("read_only_mounts", "malformed mountinfo");
      }
      return [fields[4], fields[5].split(",")];
    }),
  );
}

// The launcher supplies these arguments before any worker code runs. Never read limits from RPC.
function resourceProfile(args) {
  const limits = args.slice(0, 4);
  const profile = args[4];
  const [memoryBytes, nanoCpus, budgetBytes, nodeCpus] = limits.map(Number);
  if (
    !(
      args.length === 4 ||
      (args.length === 5 && profile === "engine-runsc") ||
      (profile === "kubernetes" &&
        (args.length === 11 || (args.length === 12 && args[5] === "probe")))
    ) ||
    !limits.every((arg) => /^[1-9][0-9]{0,15}$/.test(arg) && Number.isSafeInteger(Number(arg))) ||
    memoryBytes < 64 * 1024 * 1024 ||
    memoryBytes > budgetBytes / 4 ||
    nanoCpus < 100_000_000 ||
    nanoCpus > nodeCpus * 1e9
  ) {
    throw new IsolationCheckError("resource_profile", "invalid");
  }
  return { memoryBytes, nanoCpus, profile };
}

function verifyUserNamespace() {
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
}

function verifySandboxKernel() {
  check("sandbox_kernel", () => {
    // Before ee08a593ac the Sentry advertised a generic Linux release. Require its
    // synthetic boot message on both sides of that change and never log the kernel ring.
    const version = /^Linux version (?:4\.4\.0|4\.19\.0-gvisor)(?: |$)/.test(read("/proc/version"));
    const log = spawnSync("/usr/bin/dmesg", ["--syslog", "--notime"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024,
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const sentry = !log.error && log.status === 0 && /^Starting gVisor\.\.\.$/m.test(log.stdout);
    return {
      ok: process.pid === 1 && process.getuid() === USER && version && sentry,
      observed: `pid=${process.pid} uid=${process.getuid()} version=${version} sentry=${sentry}`,
    };
  });
}

function verifySandbox() {
  const { memoryBytes, nanoCpus, profile } = resourceProfile(process.argv.slice(2));
  if (profile === undefined) {
    verifyUserNamespace();
  } else {
    // Re-exec PID 1 so the worker inherits both soft and hard limits. The marker only
    // prevents recursion. Admission always checks the resulting /proc/self/limits below.
    if (process.env.CAPYBARA_ENTRY_LIMITED !== "1") {
      const wrapper = "/usr/bin/prlimit";
      process.execve(
        wrapper,
        [wrapper, "--nofile=128:128", "--core=0:0", "--nproc=32:32", "--", ...process.argv],
        { ...process.env, CAPYBARA_ENTRY_LIMITED: "1" },
      );
    }
    verifySandboxKernel();
  }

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
    const interfaces = Object.values(networkInterfaces());
    if (profile === "kubernetes") {
      // Dual-stack addresses on the same interface count once.
      const count = interfaces.filter((addresses) =>
        addresses.some((info) => !info.internal),
      ).length;
      return { ok: count === 1, observed: `external interfaces=${count}` };
    }
    const external = interfaces.flat().filter((info) => !info.internal);
    return { ok: external.length === 0, observed: `external addresses=${external.length}` };
  });

  const mountOptions = mountOptionsOf(readFor("read_only_mounts", "/proc/self/mountinfo"));
  const mode = (point) => {
    const flags = mountOptions.get(point);
    return flags === undefined ? "absent" : flags.includes("ro") ? "ro" : "not-ro";
  };
  check("read_only_mounts", () => ({
    ok: mountOptions.get("/")?.includes("ro") && mountOptions.get("/app/extension")?.includes("ro"),
    observed: `/=${mode("/")} /app/extension=${mode("/app/extension")}`,
  }));
  check("tmp_mount", () => {
    const fs = statfsSync("/tmp");
    const flags = mountOptions.get("/tmp") ?? [];
    const required = ["noexec", "nosuid", "nodev"];
    return {
      ok:
        required.every((flag) => flags.includes(flag)) &&
        fs.type === 0x01021994 &&
        fs.bsize * fs.blocks <= SCRATCH,
      observed:
        `${required.map((flag) => `${flag}=${flags.includes(flag)}`).join(" ")} ` +
        `tmpfs=${fs.type === 0x01021994} bytes=${count(String(fs.bsize * fs.blocks))}`,
    };
  });

  check("memory_limit", () => {
    const max = read("/sys/fs/cgroup/memory.max");
    const swap = read("/sys/fs/cgroup/memory.swap.max");
    const bytes = Number(max);
    return {
      ok: bytes > 0 && bytes <= memoryBytes && swap === "0",
      observed: `memory.max=${count(max)} memory.swap.max=${count(swap)}`,
    };
  });
  check("process_limit", () => {
    const max = read("/sys/fs/cgroup/pids.max");
    const processes = Number(max);
    return { ok: processes > 1 && processes <= 32, observed: `pids.max=${count(max)}` };
  });
  check("cpu_limit", () => {
    const raw = read("/sys/fs/cgroup/cpu.max");
    const [rawQuota, rawPeriod] = raw.split(/\s+/);
    const quota = Number(rawQuota);
    const period = Number(rawPeriod);
    return {
      ok:
        Number.isSafeInteger(quota) &&
        Number.isSafeInteger(period) &&
        quota > 0 &&
        period > 0 &&
        BigInt(quota) * 1_000_000_000n <= BigInt(period) * BigInt(nanoCpus),
      observed: `cpu.max=${count(rawQuota)} ${count(rawPeriod)}`,
    };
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
  if (profile !== undefined) {
    check("nproc", () => ({
      ok: /^Max processes\s+32\s+32\s+processes\s*$/m.test(limits),
      observed: `nproc=${limitLine(limits, "Max processes")}`,
    }));
  }
}

function sampleCpu(diagnostic) {
  if (!diagnostic && process.stderr.writableNeedDrain) return;
  try {
    const [quota, period] = read("/sys/fs/cgroup/cpu.max").split(/\s+/);
    const values = Object.fromEntries(
      read("/sys/fs/cgroup/cpu.stat")
        .split("\n")
        .map((line) => line.trim().split(/\s+/)),
    );
    // Throttled time, not throttled periods: its share of elapsed time means the same at any
    // CFS period (#1519).
    const counters = [values.usage_usec, values.throttled_usec, quota, period];
    if (!counters.every((value) => /^[0-9]{1,16}$/.test(value ?? ""))) return;
    const stamp = process.hrtime.bigint() / 1000n;
    const sample = `capybara-cpu-v2 ${stamp} ${counters.join(" ")}\n`;
    if (diagnostic) diagnostic(sample);
    else process.stderr.write(sample);
  } catch {
    // CPU accounting is advisory; an unavailable counter leaves ordinary admission in place.
  }
}

function spawnWorker() {
  // One GC thread: parallel helpers can spend the lane's CPU quota at once and stall the worker's
  // event loop for the rest of the CFS period (#1519). Worker heaps are small.
  return spawn(process.execPath, ["--single-threaded-gc", WORKER], {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp" },
    // A worker can access startup config and connection data before it answers initialize.
    stdio: ["pipe", "pipe", "ignore"],
  });
}

async function supervise() {
  const args = process.argv.slice(2);
  if (args[0] === "fetch" || (args.length === 1 && args[0] === "probe-init")) {
    if (process.pid !== 1 || process.getuid() !== 10002) throw Error("Invalid fetch identity");
    if (args[0] === "probe-init") return;
    return fetchPackage(args.slice(1));
  }
  try {
    verifySandbox();
  } catch (error) {
    if (args[4] !== "kubernetes" || args.length !== 11) throw error;
    const message = failureLine(error);
    process.exitCode = 78;
    process.stderr.write(message);
    await startLinked(args.slice(5), spawnWorker, (code) => process.exit(code), undefined, message);
    return;
  }
  if (args[4] === "kubernetes") {
    if (args.length === 12 && args[5] === "probe") return probeNetwork(args.slice(6));
    const link = await startLinked(args.slice(5), spawnWorker, (code) => process.exit(code));
    process.on("SIGTERM", () => link.stop());
    process.on("SIGINT", () => link.stop());
    setInterval(() => sampleCpu(link.diagnostic), 1000).unref();
    return;
  }
  const child = spawnWorker();
  setInterval(sampleCpu, 1000).unref();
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

function failureLine(error) {
  const detail =
    error instanceof IsolationCheckError
      ? `: ${error.check}${error.observed ? ` (${String(error.observed).slice(0, OBSERVED_CHARS)})` : ""}`
      : ": startup_check (unavailable)";
  return `The extension sandbox failed its mandatory Linux isolation check${detail}.\n`;
}

supervise().catch((error) => {
  if (process.exitCode !== 78) process.stderr.write(failureLine(error));
  process.exitCode = 78;
});
