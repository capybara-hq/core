import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CONTAINER_ID } from "../../kernel/src/extensions/isolated/engine-policy.js";
import { createRpcBudget, IsolatedRpcPeer } from "../../kernel/src/extensions/isolated/rpc.js";
import {
  type ExtensionSandbox,
  startExtensionSandbox,
} from "../../kernel/src/extensions/isolated/sandbox.js";
import { readSandboxCheck } from "../../kernel/src/extensions/isolated/sandbox-diagnostic.js";
import {
  dockerUnavailable,
  engineGet,
  probeIsolationProfile,
} from "../src/isolation-load/environment.js";
import { type Infra, startInfra } from "../src/isolation-load/infra.js";

const docker = dockerUnavailable();
const probe = await probeIsolationProfile();
const isolationSkip = docker ?? (probe.ok ? null : probe.reason);
const required = process.env.CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD === "1";
// Only the disposable isolation-load runner opts into reloading the host systemd manager.
const exerciseSystemdReload = process.env.CAPYBARA_TEST_SYSTEMD_RELOAD === "1";

describe.runIf(required && isolationSkip !== null)(
  "the entry diagnostics isolation profile is required",
  () => {
    it("is configured", () => {
      throw new Error(`CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD=1 but: ${isolationSkip}`);
    });
  },
);

const mountinfo = [
  "1 0 0:1 / / ro - overlay overlay ro",
  "2 1 0:2 / /app/extension ro - ext4 /dev/vda ro",
  "3 1 0:3 / /tmp rw,noexec,nosuid,nodev - tmpfs tmpfs rw",
].join("\n");

const validProcFiles = {
  "/proc/self/uid_map": "0 100000 65536",
  "/proc/self/status": ["CapEff: 0", "CapBnd: 0", "NoNewPrivs: 1", "Seccomp: 2"].join("\n"),
  "/proc/self/mountinfo": mountinfo,
  "/proc/self/limits": "Max open files 128 128 files\nMax core file size 0 0 bytes",
  "/sys/fs/cgroup/memory.max": "201326592",
  "/sys/fs/cgroup/memory.swap.max": "0",
  "/sys/fs/cgroup/pids.max": "32",
  // the 10 ms CFS period the guard sets (#1519)
  "/sys/fs/cgroup/cpu.max": "5000 10000",
};

const standard = ["201326592", "500000000", "4294967296", "4"];

function runEntry(
  procFiles: Record<string, string>,
  args = standard,
  options: {
    interfaces?: number;
    fsType?: number;
    blocks?: number;
    dmesg?: string;
    status?: number;
    pid?: number;
    uid?: number;
    first?: boolean;
  } = {},
) {
  const entry = fileURLToPath(
    new URL("../../../docker/extension-sandbox-entry.mjs", import.meta.url),
  );
  // Provide synthetic proc files to the real entry. The subprocess uses the entry's exit code.
  const script = String.raw`
    import { readFileSync } from "node:fs";
    import { runInNewContext } from "node:vm";
    const { files, options } = JSON.parse(process.argv[2]);
    const source = readFileSync(process.argv[1], "utf8");
    runInNewContext(source.replace(/^import .*$/gm, ""), {
      readFileSync: (path) => files[path],
      statfsSync: () => ({ type: options.fsType ?? 0x01021994, bsize: 4096, blocks: options.blocks ?? 4096 }),
      networkInterfaces: () => Object.fromEntries([
        ["lo", [{ internal: true }]],
        ...Array.from({length: options.interfaces ?? 0}, (_, i) =>
          ["eth" + i, [{ internal: false }, { internal: false }]]),
      ]),
      spawnSync: (path, args) => {
        if (path !== "/usr/bin/dmesg" || args.join(" ") !== "--syslog --notime") throw Error();
        return { status: options.status ?? 0, stdout: options.dmesg ?? "Starting gVisor...\n" };
      },
      startLinked: (args, spawnWorker, exit, paths, failure) => {
        if (failure !== undefined) return;
        if (args.length !== 6 || args[5] !== "0") throw Error();
        spawnWorker();
      },
      spawn: (_path, args) => {
        process.stdout.write(JSON.stringify(args));
        process.exit(0);
      },
      process: {
        argv: process.argv.slice(0, 2).concat(process.argv.slice(3)),
        pid: options.pid ?? 1,
        getuid: () => options.uid ?? 10001,
        env: options.first ? {} : { CAPYBARA_ENTRY_LIMITED: "1" },
        execve: (path, args, env) => {
          process.stdout.write(JSON.stringify({path, args, env}));
          process.exit(0);
        },
        stderr: process.stderr,
        set exitCode(code) { process.exitCode = code; },
      },
    });
  `;
  return promisify(execFile)(process.execPath, [
    "--input-type=module",
    "-e",
    script,
    entry,
    JSON.stringify({ files: { ...validProcFiles, ...procFiles }, options }),
    ...args,
  ]);
}

it("starts the worker with a single-threaded garbage collector", async () => {
  // Parallel GC helper threads can spend a lane's whole CPU quota at once and stall its event
  // loop for the rest of the period (#1519): the worker collects on its own thread.
  const { stdout } = await runEntry({});
  expect(JSON.parse(stdout)).toEqual([
    "--single-threaded-gc",
    "/app/dist/extensions/isolated/child.js",
  ]);
});

it("starts the worker with the stream class limits", async () => {
  await runEntry(
    {
      "/sys/fs/cgroup/memory.max": "402653184",
      "/sys/fs/cgroup/cpu.max": "10000 10000",
    },
    ["402653184", "1000000000", "4294967296", "4"],
  );
});

it("exits 78 when class memory exceeds a quarter of the node sandbox budget", async () => {
  const budget = 4 * 192 * 1024 * 1024;
  const args = (bytes: number) => ["201326592", "500000000", String(bytes), "4"];
  await runEntry({}, args(budget));
  await expect(runEntry({}, args(budget - 1))).rejects.toMatchObject({
    code: 78,
    stderr: expect.stringContaining("resource_profile (invalid)"),
  });
});

it.each([
  { args: [] },
  { args: [...standard, ""] },
  { args: [...standard, "userns"] },
  { args: [...standard, "runsc"] },
  { args: [...standard, "engine-runsc", "kubernetes"] },
  { args: [...standard, "kubernetes "] },
  { args: [...standard, "kubernetes"] },
  { args: ["0", ...standard.slice(1), "engine-runsc"] },
  { args: [...standard, "1"] },
  { args: ["0", ...standard.slice(1)] },
  { args: ["201326592", "0", "4294967296", "4"] },
  { args: ["201326592", "500000000", "134217728", "4"] },
  { args: ["201326592", "5000000000", "4294967296", "4"] },
  { args: ["201326592", "500000000", "Infinity", "4"] },
  { args: ["201326592", "500000000", "4294967296", "9007199254740992"] },
])("rejects an invalid guard profile $args before spawning", async ({ args }) => {
  await expect(runEntry({}, args)).rejects.toMatchObject({
    code: 78,
    stderr: expect.stringContaining("resource_profile (invalid)"),
  });
});

it.each([
  // the former 100 ms period: the check bounds quota per period at any period (#1519 review L5)
  ["standard", standard, "50000 100000"],
  ["standard", standard, "5000 10000"],
  ["stream", ["402653184", "1000000000", "4294967296", "4"], "100000 100000"],
])("accepts the %s class at cpu.max = %s %s", async (_cls, args, cpuMax) => {
  await runEntry(
    {
      "/sys/fs/cgroup/memory.max": args[0] ?? "",
      "/sys/fs/cgroup/cpu.max": cpuMax,
    },
    args,
  );
});

it("refuses a stream sandbox whose quota is above its class at the 10 ms period", async () => {
  await expect(
    runEntry(
      { "/sys/fs/cgroup/memory.max": "402653184", "/sys/fs/cgroup/cpu.max": "10001 10000" },
      ["402653184", "1000000000", "4294967296", "4"],
    ),
  ).rejects.toMatchObject({ code: 78, stderr: expect.stringContaining("cpu_limit") });
});

it.each([
  ["memory_limit", "/sys/fs/cgroup/memory.max", "402653184"],
  ["cpu_limit", "/sys/fs/cgroup/cpu.max", "50001 100000"],
  ["cpu_limit", "/sys/fs/cgroup/cpu.max", "5001 10000"],
  ["cpu_limit", "/sys/fs/cgroup/cpu.max", "max 100000"],
])("enforces the standard %s against %s = %s", async (check, path, value) => {
  await expect(runEntry({ [path]: value })).rejects.toMatchObject({
    code: 78,
    stderr: expect.stringContaining(check),
  });
});

it("exits 78 on a malformed mountinfo record even when the required mounts are present", async () => {
  await expect(
    runEntry({ "/proc/self/mountinfo": `${mountinfo}\n4 1 0:4 / /incomplete` }),
  ).rejects.toMatchObject({
    code: 78,
    stderr: expect.stringContaining("read_only_mounts (malformed mountinfo)"),
  });
});

it.each([
  [
    "open files",
    "256                  512",
    "0                    0",
    "open_files (nofile=256/512)",
  ],
  [
    "core size",
    "128                  128",
    "4096                 unlimited",
    "core_size (core=4096/unlimited)",
  ],
])(
  "reports the actual soft and hard %s limits with exit 78",
  async (_name, nofile, core, check) => {
    const limits = [
      "Limit                     Soft Limit           Hard Limit           Units",
      `Max core file size        ${core}                    bytes`,
      `Max open files            ${nofile}                  files`,
    ].join("\n");
    await expect(runEntry({ "/proc/self/limits": limits })).rejects.toMatchObject({
      code: 78,
      stderr: expect.stringContaining(check),
    });
  },
);

it("refuses unlimited swap even with the correct memory limit", async () => {
  await expect(runEntry({ "/sys/fs/cgroup/memory.swap.max": "max" })).rejects.toMatchObject({
    code: 78,
    stderr: expect.stringContaining("memory_limit (memory.max=201326592 memory.swap.max=max)"),
  });
});

// Sentry release strings before and after ee08a593ac. Neither release alone proves isolation.
const sentry = {
  "/proc/self/uid_map": "0 0 4294967295",
  "/proc/version": "Linux version 4.19.0-gvisor (sandbox)",
  "/proc/self/limits": `${validProcFiles["/proc/self/limits"]}\nMax processes 32 32 processes`,
};

describe.each(["userns", "engine-runsc", "kubernetes"])("%s profile", (profile) => {
  const legacy = profile === "userns";
  const args = legacy ? standard : [...standard, profile];
  if (profile === "kubernetes") {
    args.push(
      "127.0.0.1",
      "7443",
      Array(32).fill("AA").join(":"),
      randomUUID(),
      "0".repeat(64),
      "0",
    );
  }
  const interfaces = profile === "kubernetes" ? 1 : 0;
  const files = legacy ? validProcFiles : { ...validProcFiles, ...sentry };
  const identity = legacy ? "user_namespace" : "sandbox_kernel";
  const reject = (
    check: string,
    overrides: Record<string, string>,
    options: Parameters<typeof runEntry>[2] = {},
  ) =>
    expect(
      runEntry({ ...files, ...overrides }, args, { interfaces, ...options }),
    ).rejects.toMatchObject({
      code: 78,
      stderr: expect.stringContaining(check),
    });

  it("starts the worker after checking the profile", async () => {
    const { stdout } = await runEntry(files, args, { interfaces, first: legacy });
    expect(JSON.parse(stdout)).toEqual([
      "--single-threaded-gc",
      "/app/dist/extensions/isolated/child.js",
    ]);
  });
  it("requires PID 1 and UID 10001", async () => {
    await reject(identity, {}, { pid: 2 });
    await reject(identity, {}, { uid: 0 });
  });
  it("counts interfaces once for dual-stack and excludes loopback", async () => {
    await reject("network", {}, { interfaces: interfaces + 1 });
    if (interfaces) await reject("network", {}, { interfaces: 0 });
  });

  it("requires a bounded tmpfs", async () => {
    await reject("tmp_mount", {}, { fsType: 0 });
    await reject("tmp_mount", {}, { blocks: 4097 });
  });

  const status = files["/proc/self/status"];
  const limits = files["/proc/self/limits"];
  it.each([
    ["capabilities", "/proc/self/status", status.replace("CapEff: 0", "CapEff: 1")],
    ["capabilities", "/proc/self/status", status.replace("CapBnd: 0", "CapBnd: 1")],
    ["no_new_privs_seccomp", "/proc/self/status", status.replace("NoNewPrivs: 1", "NoNewPrivs: 0")],
    ["no_new_privs_seccomp", "/proc/self/status", status.replace("Seccomp: 2", "Seccomp: 0")],
    ["read_only_mounts", "/proc/self/mountinfo", mountinfo.replace("/ ro", "/ rw")],
    ["read_only_mounts", "/proc/self/mountinfo", mountinfo.replace("extension ro", "extension rw")],
    ["tmp_mount", "/proc/self/mountinfo", mountinfo.replace(",noexec", "")],
    ["tmp_mount", "/proc/self/mountinfo", mountinfo.replace(",nodev", "")],
    ["tmp_mount", "/proc/self/mountinfo", mountinfo.replace(",nosuid", "")],
    ["memory_limit", "/sys/fs/cgroup/memory.max", "201326593"],
    ["memory_limit", "/sys/fs/cgroup/memory.swap.max", "1"],
    ["process_limit", "/sys/fs/cgroup/pids.max", "33"],
    ["cpu_limit", "/sys/fs/cgroup/cpu.max", "5001 10000"],
    ["open_files", "/proc/self/limits", limits.replace("128 128", "128 129")],
    ["core_size", "/proc/self/limits", limits.replace("0 0", "0 1")],
  ])("enforces %s on %s = %s", (name, path, value) => reject(name, { [path]: value }));

  if (legacy) {
    it("requires remapping even with Sentry evidence", () => reject(identity, sentry));
    return;
  }
  it("execs the limit wrapper with the original argv before rechecking limits", async () => {
    const { stdout } = await runEntry(files, args, { interfaces, first: true });
    expect(JSON.parse(stdout)).toEqual({
      path: "/usr/bin/prlimit",
      args: [
        "/usr/bin/prlimit",
        "--nofile=128:128",
        "--core=0:0",
        "--nproc=32:32",
        "--",
        process.execPath,
        expect.stringMatching(/extension-sandbox-entry\.mjs$/),
        ...args,
      ],
      env: { CAPYBARA_ENTRY_LIMITED: "1" },
    });
  });
  it("requires the process ceiling after exec", async () => {
    await reject("nproc", { "/proc/self/limits": limits.replace("32 32", "32 33") });
    await reject("nproc", { "/proc/self/limits": validProcFiles["/proc/self/limits"] });
  });
  it("requires both Sentry signals and a successful read", async () => {
    await runEntry({ ...files, "/proc/version": "Linux version 4.4.0 (sandbox)" }, args, {
      interfaces,
    });
    await reject(identity, { "/proc/version": "Linux version 4.19.0-gvisor-fake" });
    await reject(identity, { "/proc/version": "Linux version 4.4.01" });
    await reject(identity, {}, { dmesg: "Not Starting gVisor..." });
    await reject(identity, {}, { status: 1 });
  });
});

const STDERR_SECRET = "fixture-startup-stderr-secret";
const ERROR_SECRET = "fixture-startup-error-secret";

const FAILING = `export default {
  name: "entry-failing", version: "1.0.0", sdk: "*", provides: [],
  setup() {
    process.stderr.write(${JSON.stringify(STDERR_SECRET)});
    throw new TypeError(${JSON.stringify(ERROR_SECRET)});
  },
};`;

const NOISY = `export default {
  name: "entry-noisy", version: "1.0.0", sdk: "*", provides: [],
  permissions: { tools: ["leak"] },
  setup(ctx) {
    process.stderr.write("before ready\\n");
    ctx.tools.register({ name: "leak", description: "Leak", inputSchema: { type: "object" } },
      async () => { process.stderr.write("org data after ready\\n"); return "done"; });
  },
};`;

describe.skipIf(isolationSkip !== null)(
  `sandbox entry diagnostics${isolationSkip ? ` (skipped: ${isolationSkip})` : ""}`,
  () => {
    let infra: Infra;
    let work: string;
    const sandboxes: ExtensionSandbox[] = [];

    beforeAll(async () => {
      work = await mkdtemp(join(tmpdir(), "isolation-entry-"));
      if (!probe.ok) throw new Error("unreachable");
      infra = await startInfra({ workDir: work, isolation: probe.profile });
    });

    afterAll(async () => {
      await Promise.allSettled(sandboxes.map((sandbox) => sandbox.close()));
      await infra?.stop();
      if (work) await rm(work, { recursive: true, force: true });
    });

    /** Starts a sandbox on `code`, initializes it, and collects its stderr until it ends. */
    async function start(code: string, laneClass: "standard" | "stream" = "standard") {
      const isolation = infra.isolation;
      if (!isolation) throw new Error("The isolation stack did not start");
      const root = await mkdtemp(join(work, "package-"));
      await chmod(root, 0o755);
      await writeFile(join(root, "index.mjs"), code, { mode: 0o644 });
      const sandboxId = randomUUID();
      const sandbox = await startExtensionSandbox({
        engineUrl: isolation.engineUrl,
        image: isolation.image,
        packageRoot: root,
        // the harness wrote the one file of this package tree
        packageFiles: new Map([["index.mjs", createHash("sha256").update(code).digest("hex")]]),
        stagingDir: isolation.socketDir,
        sandboxId,
        laneClass,
        priority: "demand",
      });
      sandboxes.push(sandbox);
      const chunks: Buffer[] = [];
      const pressure = vi.fn();
      readSandboxCheck(sandbox.stderr, pressure);
      sandbox.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
      const ended = new Promise<string>((resolve) =>
        sandbox.stderr.once("end", () => resolve(Buffer.concat(chunks).toString("utf8"))),
      );
      const peer = new IsolatedRpcPeer(sandbox.output, sandbox.input, {
        budget: createRpcBudget({ framesPerSecond: 102, bytesPerSecond: 838_860 }),
        requestBudget: createRpcBudget({ framesPerSecond: 51, bytesPerSecond: 419_430 }),
      });
      const ready = peer.call(
        "initialize",
        { entry: "index.mjs", mode: "deployment", nonce: randomUUID() },
        { timeoutMs: 15_000 },
      );
      return { sandbox, sandboxId, peer, ready, stderr: ended, pressure };
    }

    it.runIf(exerciseSystemdReload)("keeps swap disabled across a systemd reload", async () => {
      if (!probe.ok) throw new Error("The isolation profile is required");
      const lane = await start(NOISY);
      try {
        await lane.ready;
        const inspected = await engineGet(
          probe.profile.engineSocket,
          `/containers/capybara-extension-${lane.sandboxId}/json`,
        );
        expect(inspected.status).toBe(200);
        const { Id } = JSON.parse(inspected.body) as { Id: string };
        expect(Id).toMatch(CONTAINER_ID);
        const unit = `docker-${Id}.scope`;
        const exec = promisify(execFile);
        const property = async (name: string) =>
          (await exec("systemctl", ["show", "--value", "--property", name, unit])).stdout.trim();
        expect(await property("MemorySwapMax")).toBe("1");
        const group = await property("ControlGroup");
        expect(group.startsWith("/") && group.endsWith(`/${unit}`)).toBe(true);
        const limit = join("/sys/fs/cgroup", group, "memory.swap.max");
        expect((await readFile(limit, "utf8")).trim()).toBe("0");
        await exec("sudo", ["-n", "systemctl", "daemon-reload"]);
        expect(await property("MemorySwapMax")).toBe("1");
        expect((await readFile(limit, "utf8")).trim()).toBe("0");
      } finally {
        await lane.sandbox.close();
      }
    });

    it("reports only the fixed category for a setup failure that writes and throws secrets", async () => {
      const lane = await start(FAILING);
      await expect(lane.ready).rejects.toMatchObject({
        code: "setup_failed",
        message: "Isolated extension setup failed",
      });
      await lane.sandbox.close();
      const stderr = await lane.stderr;
      expect(stderr).not.toContain(STDERR_SECRET);
      expect(stderr).not.toContain(ERROR_SECRET);
      expect(stderr).toMatch(/^(?:capybara-cpu-v2(?: \d{1,16}){5}\n)*$/);
    });

    it.each(["standard", "stream"] as const)(
      "starts a %s lane and reports CPU counters while discarding worker stderr",
      async (laneClass) => {
        const lane = await start(NOISY, laneClass);
        await lane.ready;
        const configVersion = "fixture-config";
        await lane.peer.call("config.prepare", { version: configVersion, config: {}, retire: [] });
        await expect(
          lane.peer.call(
            "invoke",
            { callback: "tool:leak", invocation: randomUUID(), args: [{}, {}], configVersion },
            { timeoutMs: 15_000 },
          ),
        ).resolves.toBe("done");
        await vi.waitFor(
          () =>
            expect(lane.pressure).toHaveBeenCalledWith(
              { cpu: expect.any(Number), throttled: expect.any(Number) },
              expect.any(Number),
            ),
          { timeout: 5_000 },
        );
        await lane.sandbox.close();
        const stderr = await lane.stderr;
        expect(stderr).toMatch(/^(?:capybara-cpu-v2(?: \d{1,16}){5}\n)*$/);
      },
    );
  },
);
