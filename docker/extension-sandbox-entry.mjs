import { spawn } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { networkInterfaces } from "node:os";

const USER = 10001;
const MEMORY = 192 * 1024 * 1024;
const SCRATCH = 16 * 1024 * 1024;
const WORKER = "/app/dist/extensions/isolated/child.js";

const read = (path) => readFileSync(path, "utf8").trim();

function assert(ok) {
  if (!ok) throw new Error("A mandatory isolation control was not applied");
}

function verifySandbox() {
  const identity = read("/proc/self/uid_map")
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const mapping = identity.find(([guest, , count]) => guest <= USER && USER < guest + count);
  assert(process.pid === 1 && process.getuid() === USER && mapping && mapping[0] !== mapping[1]);

  const status = read("/proc/self/status");
  assert(/^CapEff:\s+0+$/m.test(status) && /^CapBnd:\s+0+$/m.test(status));
  assert(/^NoNewPrivs:\s+1$/m.test(status) && /^Seccomp:\s+2$/m.test(status));
  assert(
    Object.values(networkInterfaces())
      .flat()
      .every((info) => info.internal),
  );

  const mountOptions = new Map(
    read("/proc/self/mountinfo")
      .split("\n")
      .map((line) => {
        const fields = line.split(" ");
        return [fields[4], fields[5].split(",")];
      }),
  );
  assert(
    mountOptions.get("/")?.includes("ro") && mountOptions.get("/app/extension")?.includes("ro"),
  );
  assert(["noexec", "nosuid", "nodev"].every((flag) => mountOptions.get("/tmp")?.includes(flag)));
  const fs = statfsSync("/tmp");
  assert(fs.type === 0x01021994 && fs.bsize * fs.blocks <= SCRATCH);

  const maxMemory = Number(read("/sys/fs/cgroup/memory.max"));
  const maxProcesses = Number(read("/sys/fs/cgroup/pids.max"));
  const [quota, period] = read("/sys/fs/cgroup/cpu.max").split(/\s+/).map(Number);
  assert(maxMemory > 0 && maxMemory <= MEMORY && read("/sys/fs/cgroup/memory.swap.max") === "0");
  assert(maxProcesses > 1 && maxProcesses <= 32 && quota > 0 && period > 0 && quota * 2 <= period);
  const limits = read("/proc/self/limits");
  assert(/^Max open files\s+128\s+128\s+files\s*$/m.test(limits));
  assert(/^Max core file size\s+0\s+0\s+bytes\s*$/m.test(limits));
}

function supervise() {
  verifySandbox();
  const child = spawn(process.execPath, [WORKER], {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp" },
    // Plugin diagnostics use the filtered log RPC. Discard raw stderr even before registration.
    stdio: ["pipe", "pipe", "ignore"],
  });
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
} catch {
  process.stderr.write("The extension sandbox failed its mandatory Linux isolation check.\n");
  process.exitCode = 78;
}
