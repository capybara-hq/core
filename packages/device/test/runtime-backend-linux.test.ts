import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  statfsSync,
  symlinkSync,
} from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, get, type Server } from "node:http";
import {
  createConnection,
  createServer as createNetServer,
  type Server as NetServer,
} from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExecNetworkReport,
  ExecResult,
  OperationRules,
  SandboxOperationScope,
} from "@capybara-hq/plugin-sdk";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { linuxAppArmorRestriction } from "../src/exec/apparmor.js";
import { findInSystemDirs, SYSTEM_DIRS, SYSTEM_PROGRAMS } from "../src/exec/linux-binaries.js";
import { ConnectionNetns } from "../src/exec/linux-netns.js";
import {
  CONFLICT_MARK,
  OVERLAY_MAX_BYTES,
  OVERLAY_MOUNTER,
  overlayLauncher,
} from "../src/exec/linux-overlay.js";
import { boundSocketPaths } from "../src/exec/linux-service-sockets.js";
import {
  discardSpareWorker,
  spareWorkerLoaded,
  startMacOperationWorker,
} from "../src/exec/operation-worker.js";
import { overlayUpperProblem } from "../src/exec/overlay-fs.js";
import { SANDBOX_NO_PROXY } from "../src/exec/runtime-config.js";
import { acquireSealedRuntime } from "../src/exec/runtime-source.js";
import {
  type LinuxSandboxProbeOptions,
  linuxInstallHint,
  linuxNamespaceProblems,
  linuxSandboxProbe,
  probeFailure,
  sandboxAvailability,
} from "../src/exec/sandbox-check.js";
import { type FixedRules, fixedRules } from "../src/rules/fixed.js";
import { osSandboxRequired } from "./helpers/require-os-sandbox.js";
import {
  createRuntimeBackend,
  type RuntimeBackend,
  type RuntimeBackendOptions,
} from "./helpers/runtime-backend.js";
import { removeTempParent, testDeviceId } from "./mac-temp-parent.js";
import { sealWorkspaceRuntime } from "./runtime-seal.js";

// Linux and WSL2 run every sandboxed command through sandbox-runtime (bubblewrap) inside the
// connection's one network namespace (device model simplification design, §6.1; the phase 1 plan's
// "Linux loopback spike"): real bwrap, real pasta, real proxy. Each command writes an overlay of its
// write roots, and the device merges what the macOS rules allow (linux-overlay.ts): real overlays.
// The overlay's upper directory cannot be on overlayfs (a container's root): run with TMPDIR on a
// real file system.

const linux = process.platform === "linux";
const availability = linux ? sandboxAvailability() : undefined;
const missing = availability && !availability.ok ? availability.reason : undefined;
if (linux && missing) console.log(`runtime-backend-linux: skipped, ${missing}`);
const ready = linux && !missing;

const DEVICE_ID = testDeviceId("runtime-backend-linux");
const seal = { runtimeHash: "", cleanup: async () => {} };
const deviceRoot = resolve(fileURLToPath(import.meta.url), "../..");
let root = "";
let project = "";
let home = "";
let denied = "";
let state = "";
let fixed: FixedRules;
let netns: ConnectionNetns;
let backend: RuntimeBackend;
let overlayDir = "";
const servers: Server[] = [];
const diagnostics: string[] = [];
/** A backend over the test's machine, with `over` set. */
const backendWith = (over: Partial<RuntimeBackendOptions> = {}) =>
  createRuntimeBackend({
    outsideSandbox: async () => {},
    fixed,
    stateDir: state,
    runtimeHash: seal.runtimeHash,
    netns,
    overlayDir,
    onDiagnostic: (t) => diagnostics.push(t),
    ...over,
  });

beforeAll(async () => {
  if (!ready) return;
  root = await realpath(await mkdtemp(join(tmpdir(), "cap-rt-linux-")));
  project = join(root, "project");
  home = join(root, "home");
  denied = join(root, "denied");
  state = join(root, "state");
  for (const d of [project, home, denied, state]) await mkdir(d, { mode: 0o700 });
  // staged inside the state directory every command is denied, as the program stages it: the
  // runtime runs its seccomp helper from there inside the sandbox (hidden, every command exited
  // 127 in 0.1.0-rc.60)
  Object.assign(seal, await sealWorkspaceRuntime(state));
  await writeFile(join(denied, "secret"), "top-secret");
  fixed = fixedRules({
    home,
    stateDir: state,
    connectionDir: join(state, "connections", DEVICE_ID),
    otherConnectionDirs: [denied],
  });
  netns = new ConnectionNetns({
    runDir: join(state, "connections", DEVICE_ID, "netns"),
    onDiagnostic: (t) => diagnostics.push(t),
  });
  overlayDir = join(state, "connections", DEVICE_ID, "overlay");
  backend = backendWith();
});
afterAll(async () => {
  // a command's end may be staging a spare in the state directory: wait for it
  await discardSpareWorker();
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
  await netns?.stop();
  await removeTempParent(DEVICE_ID);
  await seal.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
});

const rulesWith = (over: Partial<OperationRules> = {}): OperationRules => ({
  writeRoots: [project],
  privateHosts: [],
  publicNetwork: "open",
  ...over,
});

let ops = 0;
const scope = () =>
  ({
    operationId: `op-${++ops}`,
    tag: "t",
    deviceId: DEVICE_ID,
  }) as unknown as SandboxOperationScope;
function run(
  command: string,
  over: Partial<OperationRules> = {},
  signal: AbortSignal = AbortSignal.timeout(50_000),
  cwd = project,
  options: { background?: boolean; backend?: RuntimeBackend } = {},
): Promise<ExecResult> {
  return (options.backend ?? backend).exec(
    {
      scope: scope(),
      args: { command, cwd, timeoutMs: 40_000, maxOutputBytes: 1 << 16 },
      ...(options.background ? { background: true } : {}),
    },
    rulesWith(over),
    signal,
  );
}

/** A long-lived sandboxed command (the kernel's managed background exec), stopped by `stop()`. */
function background(command: string, over: Partial<OperationRules> = {}, cwd = project) {
  const stop = new AbortController();
  const done = run(command, over, stop.signal, cwd, { background: true }).catch((e: unknown) => e);
  return {
    async stop(): Promise<ExecResult | unknown> {
      stop.abort();
      return done;
    },
  };
}

const node = JSON.stringify(process.execPath);
const js = (source: string) => `${node} -e ${JSON.stringify(source)}`;
const httpServer = (port: number, body: string) =>
  js(
    `require('http').createServer((q,r)=>r.end(${JSON.stringify(body)})).listen(${port},'127.0.0.1');setTimeout(()=>{},60000)`,
  );
/** curl, retried for up to `seconds` (a new listener takes up to about a second to be mirrored). */
const curlUntil = (url: string, seconds = 8, extra = "") =>
  `for i in $(seq 1 ${seconds * 5}); do out=$(curl -s -m 2 ${extra} ${JSON.stringify(url)}) && break; sleep 0.2; done; printf %s "$out"`;
const network = (r: ExecResult) => r.network as ExecNetworkReport | undefined;

async function until<T>(probe: () => Promise<T | undefined> | T | undefined, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 100));
  }
}

const hostGet = (host: string, port: number) =>
  new Promise<string>((resolve, reject) => {
    const req = get({ host, port, path: "/", timeout: 3000 }, (res) => {
      let body = "";
      res.on("data", (c: Buffer) => {
        body += c.toString();
      });
      res.on("end", () => resolve(body));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
  });

describe.runIf(linux && osSandboxRequired && missing !== undefined)(
  "Linux sandbox is required",
  () => {
    it("has its dependencies", () => {
      throw new Error(`CAPYBARA_TEST_REQUIRE_OS_SANDBOX=1 but ${missing}`);
    });
  },
);

/**
 * Runs `argv` in the user and network namespaces of `pid` with CAP_NET_ADMIN kept (as the
 * namespace's owner may): what `nsenter --keep-caps` does, which util-linux has only from 2.40
 * (Ubuntu 24.04 ships 2.39). setns into the user namespace gives every capability in it; the
 * capability is made inheritable and ambient so it survives the exec of a non-root program.
 */
function asNamespaceOwner(pid: number, argv: string[]): void {
  const script = [
    "import ctypes, os, sys",
    "libc = ctypes.CDLL(None, use_errno=True)",
    "pid = sys.argv[1]",
    "for ns, flag in (('user', 0x10000000), ('net', 0x40000000)):",
    "    fd = os.open('/proc/%s/ns/%s' % (pid, ns), os.O_RDONLY)",
    "    assert libc.setns(fd, flag) == 0, os.strerror(ctypes.get_errno())",
    "    os.close(fd)",
    "class Header(ctypes.Structure): _fields_ = [('version', ctypes.c_uint32), ('pid', ctypes.c_int)]",
    "class Data(ctypes.Structure): _fields_ = [('effective', ctypes.c_uint32), ('permitted', ctypes.c_uint32), ('inheritable', ctypes.c_uint32)]",
    "header, data = Header(0x20080522, 0), (Data * 2)()",
    "assert libc.capget(ctypes.byref(header), data) == 0",
    "data[0].inheritable |= 1 << 12",
    "assert libc.capset(ctypes.byref(header), data) == 0, os.strerror(ctypes.get_errno())",
    "assert libc.prctl(47, 2, 12, 0, 0) == 0, os.strerror(ctypes.get_errno())",
    "os.execvp(sys.argv[2], sys.argv[2:])",
  ].join("\n");
  execFileSync("python3", ["-I", "-c", script, String(pid), ...argv]);
}

describe("Linux dependency check", () => {
  const probe = (over: Partial<Record<string, string | undefined>> = {}) => ({
    which: (n: string) => (over[`which:${n}`] === "" ? undefined : `/usr/bin/${n}`),
    pastaAccepts: () =>
      over.help === undefined ? { ok: true, output: "" } : { ok: false, output: over.help },
    sysctl: (p: string) => over[p],
    osRelease: () => "",
    kernelRelease: () => over.kernel ?? "6.8.0-45-generic",
    executable: (p: string) => over[`exec:${p}`] !== "",
  });
  it("accepts a complete install", () => {
    expect(linuxNamespaceProblems(probe())).toEqual([]);
  });
  it("names missing binaries, an old pasta and the AppArmor restriction", () => {
    const problems = linuxNamespaceProblems(
      probe({
        "which:nsenter": "",
        help: "pasta: unrecognized option '--no-map-gw'\nUsage: pasta",
        "/proc/sys/kernel/apparmor_restrict_unprivileged_userns": "1",
      }),
    );
    expect(problems.join("\n")).toMatch(/nsenter not installed \(util-linux\)/);
    expect(problems.join("\n")).toMatch(
      /pasta does not accept the flags it needs .*: pasta: unrecognized option '--no-map-gw'; install a newer passt/,
    );
    expect(problems.join("\n")).toMatch(/apparmor_restrict_unprivileged_userns=0/);
  });
  it("names a kernel without unprivileged overlays and a missing python3", () => {
    const problems = linuxNamespaceProblems(
      probe({ kernel: "5.10.0-28-amd64", "exec:/usr/bin/python3": "" }),
    ).join("\n");
    expect(problems).toMatch(/Linux 5\.11 or later is needed .* this kernel is 5\.10\.0-28-amd64/);
    expect(problems).toMatch(/\/usr\/bin\/python3 not installed/);
    expect(linuxNamespaceProblems(probe({ kernel: "5.11.0" }))).toEqual([]);
  });
  it("names bubblewrap, socat and ripgrep with their packages, and the hints install them", () => {
    const problems = linuxNamespaceProblems(
      probe({ "which:bwrap": "", "which:socat": "", "which:rg": "" }),
    ).join("\n");
    expect(problems).toMatch(/bwrap not installed \(bubblewrap\)/);
    expect(problems).toMatch(/socat not installed \(socat\)/);
    expect(problems).toMatch(/rg not installed \(ripgrep\)/);
    for (const os of ["ID=ubuntu", "ID=fedora", "ID=arch", "ID=debian"])
      expect(linuxInstallHint(os)).toMatch(/ ripgrep /);
    expect(linuxInstallHint("ID=ubuntu")).toMatch(/^Install them with: sudo apt install /);
    expect(linuxInstallHint("ID=fedora")).toMatch(/sudo dnf install /);
    expect(linuxInstallHint("ID=arch")).toMatch(/sudo pacman -S /);
  });
  it("names the cause of a probe command's failure: the overlay mount (125), a helper (127)", () => {
    const o = "/h/.capybara/device";
    expect(
      probeFailure(
        125,
        "capybara-device could not mount the command overlay (/w): Invalid argument\n",
        o,
      ),
    ).toMatch(
      /mounting the command's overlay .*Invalid argument.*not overlayfs, NFS, FUSE, CIFS\/SMB, 9p or eCryptfs/,
    );
    expect(probeFailure(127, "bash: /x/apply-seccomp: No such file or directory\n", o)).toMatch(
      /a program every sandboxed command starts through could not run .*apply-seccomp.*reinstall capybara-device/,
    );
    expect(probeFailure(1, "bwrap: Unknown option --foo\n", o)).toMatch(/bubblewrap 0\.8 or later/);
  });
  it("finds the sandbox's programs only as regular executables in system directories", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "cap-bins-")));
    try {
      const [dirOnly, notExec, good] = ["a", "b", "c"].map((d) => join(base, d)) as [
        string,
        string,
        string,
      ];
      for (const d of [dirOnly, notExec, good]) await mkdir(d);
      await mkdir(join(dirOnly, "bwrap"));
      await writeFile(join(notExec, "bwrap"), "#!/bin/sh\n", { mode: 0o644 });
      await writeFile(join(good, "bwrap"), "#!/bin/sh\n", { mode: 0o755 });
      expect(findInSystemDirs("bwrap", [dirOnly, notExec, good])).toBe(join(good, "bwrap"));
      expect(findInSystemDirs("bwrap", [dirOnly, notExec])).toBeUndefined();
      // PATH is never consulted, and the system directories are fixed
      expect(SYSTEM_DIRS).toEqual([
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
        "/usr/local/bin",
        "/usr/local/sbin",
      ]);
      for (const p of ["bwrap", "nsenter", "socat", "unshare", "pasta", "python3"])
        expect(SYSTEM_PROGRAMS.has(p)).toBe(true);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
  it("names AppArmor's restriction with the fix and how to keep it", () => {
    const set = linuxAppArmorRestriction((p) =>
      p === "/proc/sys/kernel/apparmor_restrict_unprivileged_userns" ? "1" : undefined,
    );
    expect(set).toMatch(/sudo sysctl kernel\.apparmor_restrict_unprivileged_userns=0/);
    expect(set).toMatch(/\/etc\/sysctl\.d\/60-capybara-device\.conf/);
    expect(linuxAppArmorRestriction(() => "0")).toBeUndefined();
  });
  it("refuses an overlay launcher that would not fit a command line", () => {
    const long = `/${"d".repeat(4000)}`;
    const mounts = Array.from({ length: 5 }, () => ({
      lower: long,
      upper: long,
      work: long,
      merged: long,
    }));
    expect(() => overlayLauncher(mounts, "/m.py")).toThrow(
      /more than the 65536 it may take \(MAX_ARG_STRLEN/,
    );
    expect(overlayLauncher(mounts.slice(0, 1), "/m.py").slice(0, 3)).toEqual([
      "/usr/bin/python3",
      "-I",
      "/m.py",
    ]);
  });
  it("refuses a state directory on overlayfs or NFS, naming the fix", () => {
    const on = (type: number) => overlayUpperProblem("/home/u/.capybara/device", () => ({ type }));
    expect(on(0x794c7630)).toMatch(
      /\/home\/u\/\.capybara\/device is on overlayfs, .*mount a volume or bind mount at ~\/\.capybara/,
    );
    expect(on(0x6969)).toMatch(/is on NFS/);
    expect(on(0x65735546)).toMatch(/is on FUSE/);
    expect(on(0xff534d42)).toMatch(/is on CIFS/);
    expect(on(0x01021997)).toMatch(/is on 9p/);
    expect(on(0xf15f)).toMatch(/is on eCryptfs/);
    expect(on(0xef53)).toBeUndefined();
  });
});

// login's probe: one command the way every sandboxed command runs (the connection's namespace,
// the device's own overlay mount, bubblewrap binding it). It must pass on bubblewrap 0.9 (Ubuntu
// 24.04), which has no --overlay.
describe.runIf(ready)("Linux login probe", () => {
  /** A home of the probe's own, its state directory, and the probe on the workspace runtime. */
  const probe = async (name: string, over: Partial<LinuxSandboxProbeOptions> = {}) => {
    const probeHome = join(root, name);
    const stateDir = join(probeHome, ".capybara/device");
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const r = await linuxSandboxProbe({
      stateDir,
      home: probeHome,
      // a source tree has no shipped manifest: the workspace runtime, staged in the probe's
      // denied directory as the program stages it
      verify: (stageIn) => sealWorkspaceRuntime(stageIn),
      ...over,
    });
    return { r, probeHome, stateDir };
  };
  // the probe sealed its own (removed) copy: the other tests launch from theirs again
  afterAll(async () => {
    if (ready) Object.assign(seal, await sealWorkspaceRuntime(state));
  });

  it("runs a real sandboxed command: its write reaches the machine; nothing is left", async () => {
    await discardSpareWorker();
    const { r, probeHome, stateDir } = await probe("probe-ok");
    expect(r).toEqual({ ok: true });
    // no spare worker started in the probe's (removed) directory, and no probe directory is left
    expect(await spareWorkerLoaded()).toBeUndefined();
    expect(readdirSync(stateDir).filter((n) => n.startsWith(".sandbox-probe-"))).toEqual([]);
    // only the (empty) socket directory remains, and an empty workspace directory
    expect(readdirSync(stateDir)).toEqual(["run"]);
    expect(readdirSync(join(stateDir, "run"))).toEqual([]);
    expect(readdirSync(join(probeHome, ".capybara/workspace"))).toEqual([]);
  });

  it("fails when the staged seccomp helper is broken", async () => {
    const { r } = await probe("probe-broken", {
      afterVerify: async (hash) => {
        const held = await acquireSealedRuntime(hash);
        held.release();
        const helper = held.stagedFile(`vendor/seccomp/${process.arch}/apply-seccomp`);
        if (!helper) throw new Error("no staged helper");
        await chmod(helper, 0o400);
      },
    });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/apply-seccomp/);
  });

  it.runIf(statfsSync("/").type === 0x794c7630)(
    "refuses a state directory on overlayfs (a container's root)",
    async () => {
      const home = await mkdtemp("/var/tmp/cap-probe-");
      try {
        const r = await linuxSandboxProbe({ stateDir: join(home, "state"), home });
        expect(!r.ok && r.reason).toMatch(/is on overlayfs, .*mount a volume or bind mount/);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );
});

describe("Linux protection helpers", () => {
  it("enumerates pathname sockets from /proc/net/unix", () => {
    const text = [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      "0000000000000000: 00000002 00000000 00010000 0001 01 1234 /run/user/1000/bus",
      "0000000000000000: 00000002 00000000 00010000 0001 01 1235 @/tmp/.X11-unix/X0",
      "0000000000000000: 00000003 00000000 00000000 0001 03 1236",
      "0000000000000000: 00000002 00000000 00010000 0001 01 1237 /var/run/docker.sock",
    ].join("\n");
    expect(boundSocketPaths(text)).toEqual(["/run/user/1000/bus", "/var/run/docker.sock"]);
    // a path with spaces is the rest of the line
    expect(
      boundSocketPaths(
        "Num RefCount Protocol Flags Type St Inode Path\n0000: 00000002 00000000 00010000 0001 01 99 /tmp/my app/s.sock",
      ),
    ).toEqual(["/tmp/my app/s.sock"]);
  });
});

describe.runIf(ready)("Linux commands through bubblewrap in one network namespace", () => {
  it("next-dev style listener shared", async () => {
    const server = background(httpServer(3000, "dev-server"));
    try {
      const second = await run(curlUntil("http://localhost:3000"));
      expect(second.stdout).toBe("dev-server");
      // a sandboxed device service (the browser service's stand-in) reaches it too
      const serviceDir = join(state, "service");
      await mkdir(serviceDir, { recursive: true, mode: 0o700 });
      await netns.start();
      const handle = await startMacOperationWorker(
        {
          kind: "exec",
          scope: scope(),
          rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
          fixed,
          args: {
            command: js(
              "require('http').get('http://127.0.0.1:3000',r=>r.pipe(process.stdout)).on('error',e=>console.log('service error',e.code))",
            ),
            cwd: serviceDir,
            timeoutMs: 20_000,
            maxOutputBytes: 1 << 16,
          },
          stateDir: state,
          runtimeHash: seal.runtimeHash,
          service: { tmpDir: serviceDir, unixSockets: [serviceDir], writeRoots: [serviceDir] },
          linuxNetnsPid: netns.pid,
          beforeLaunch: async () => {},
          onLaunch: async () => {},
        },
        AbortSignal.timeout(30_000),
      );
      expect((await handle.completion).stdout).toBe("dev-server");
    } finally {
      await server.stop();
    }
  });

  it("host loopback reachable", async () => {
    const host = createHttpServer((_q, r) => r.end("host-loopback"));
    servers.push(host);
    await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
    const port = (host.address() as { port: number }).port;
    const r = await run(curlUntil(`http://127.0.0.1:${port}/`));
    expect(r.stdout).toBe("host-loopback");
  });

  it("sets HOST=127.0.0.1 and a loopback-only NO_PROXY", async () => {
    const r = await run('printf "%s|%s|%s" "$HOST" "$NO_PROXY" "$HTTP_PROXY"');
    const [hostVar, noProxy, proxy] = r.stdout.split("|");
    expect(hostVar).toBe("127.0.0.1");
    expect(noProxy).toBe(SANDBOX_NO_PROXY);
    // the command's own relay address in the shared namespace
    expect(proxy).toMatch(/@127\.\d+\.\d+\.\d+:3128$/);
  });

  it("metadata and direct private connects refused", async () => {
    const direct = (url: string) =>
      `curl -s -m 3 --noproxy '*' -o /dev/null ${url}; echo "direct ${url} exit=$?"`;
    const r = await run(
      [
        direct("http://169.254.169.254/"),
        direct("http://10.99.0.1:8080/"),
        direct("http://192.168.1.1/"),
        "curl -s -m 5 --noproxy '' http://169.254.169.254/latest/meta-data/ | grep -c 'Connection blocked'",
        "curl -s -m 5 --noproxy '' -o /dev/null -w '%{http_code}\\n' http://10.99.0.1:8080/",
      ].join("; "),
    );
    const lines = r.stdout.trim().split("\n");
    for (const line of lines.slice(0, 3)) expect(line).not.toMatch(/exit=0$/);
    expect(lines[3]).toBe("1");
    expect(lines[4]).not.toBe("200");
    // the private host is askable, metadata never
    expect(network(r)).toEqual({ asks: ["10.99.0.1:8080"], privateAccess: [] });
  });

  it("namespace has no route but loopback", async () => {
    const r = await run(
      "ip route; echo routes-end; ip -6 route | grep -v ' dev lo ' ; echo routes6-end; " +
        "curl -s -m 3 --noproxy '*' -o /dev/null http://1.1.1.1/; echo exit=$?",
    );
    expect(r.stdout).toMatch(/^routes-end\nroutes6-end\nexit=(?!0\b)\d+\n$/);
    await netns.checkEgressInvariant();
  });

  it("two concurrent execs keep their own proxy relays", async () => {
    const host = createHttpServer((_q, r) => r.end("ok"));
    servers.push(host);
    await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
    const port = (host.address() as { port: number }).port;
    // through the proxy (no NO_PROXY), so a reused relay would answer 407
    const viaProxy = `curl -s -m 5 --noproxy '' -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:${port}/`;
    const [a, b] = await Promise.all([
      run(`${viaProxy}; sleep 1.5; ${viaProxy}`),
      run(`sleep 0.5; ${viaProxy}; ${viaProxy}`),
    ]);
    expect(a.stdout).toBe("200\n200\n");
    expect(b.stdout).toBe("200\n200\n");
  });

  it("agent listener reachable from the host on 127.0.0.1 only", async () => {
    const server = background(httpServer(3001, "agent-server"));
    try {
      await until(() => (netns.forwardedPorts().includes(3001) ? true : undefined));
      expect(await until(() => hostGet("127.0.0.1", 3001).catch(() => undefined))).toBe(
        "agent-server",
      );
      const other = Object.values(networkInterfaces())
        .flat()
        .find((i) => i && !i.internal && i.family === "IPv4")?.address;
      if (other) {
        const refused = await new Promise<string>((resolve) => {
          const c = createConnection({ host: other, port: 3001 });
          c.on("connect", () => {
            c.destroy();
            resolve("connected");
          });
          c.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
        });
        expect(refused).toBe("ECONNREFUSED");
      } else console.log("runtime-backend-linux: no non-loopback address to check");
    } finally {
      await server.stop();
    }
    await until(() => (netns.forwardedPorts().includes(3001) ? undefined : true));
  });

  it("holder exits when the device is killed", async () => {
    // a stand-in device process owning its own namespace, killed without any cleanup
    const bundle = join(root, "netns-device.mjs");
    await build({
      entryPoints: [join(deviceRoot, "src/exec/linux-netns.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: join(root, "linux-netns.mjs"),
      // the workspace SDK from source: CI checkouts have no built dist
      conditions: ["@capybara-hq/source"],
      logLevel: "silent",
    });
    await writeFile(
      bundle,
      `import { ConnectionNetns } from ${JSON.stringify(join(root, "linux-netns.mjs"))};
const n = new ConnectionNetns({ runDir: ${JSON.stringify(join(root, "killed-netns"))} });
await n.start();
console.log(String(n.pid));
setInterval(() => {}, 1000);`,
    );
    const device = spawn(process.execPath, [bundle], { stdio: ["ignore", "pipe", "inherit"] });
    const pid = Number(
      await new Promise<string>((r) => device.stdout.once("data", (b: Buffer) => r(b.toString()))),
    );
    expect(pid).toBeGreaterThan(1);
    const alive = (p: number) => {
      try {
        // a zombie no one reaped yet counts as gone
        return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${p}/stat`, "utf8"));
      } catch {
        return false;
      }
    };
    expect(alive(pid)).toBe(true);
    device.kill("SIGKILL");
    await until(() => (alive(pid) ? undefined : true), 10_000);
  });

  it("UDP between two execs", async () => {
    const server = background(
      js(
        "const s=require('dgram').createSocket('udp4');s.on('message',(m,r)=>s.send('echo:'+m,r.port,r.address));s.bind(3002,'127.0.0.1');setTimeout(()=>{},60000)",
      ),
    );
    try {
      const r = await run(
        js(
          "const c=require('dgram').createSocket('udp4');let n=0;const t=setInterval(()=>{if(++n>40){console.log('no reply');process.exit(0)}c.send('ping',3002,'127.0.0.1')},200);c.on('message',m=>{console.log(String(m));process.exit(0)})",
        ),
      );
      expect(r.stdout.trim()).toBe("echo:ping");
    } finally {
      await server.stop();
    }
  });

  /**
   * A backend in free mode on a home of its own: the write root is the connection's device
   * workspace, `~/.capybara/workspace/<deviceId>` (free mode no longer writes the home).
   */
  async function freeMode(name: string) {
    const fakeHome = join(root, name);
    const workspace = join(fakeHome, ".capybara/workspace/x");
    await mkdir(workspace, { recursive: true });
    const homeState = join(root, `${name}-state`);
    await mkdir(homeState, { mode: 0o700 });
    const homeBackend = createRuntimeBackend({
      outsideSandbox: async () => {},
      fixed: fixedRules({
        home: fakeHome,
        stateDir: join(fakeHome, ".capybara/device"),
        connectionDir: join(fakeHome, ".capybara/device/connections/x"),
        otherConnectionDirs: [],
        ownFreeRoot: workspace,
      }),
      stateDir: homeState,
      runtimeHash: seal.runtimeHash,
      netns,
      overlayDir: join(homeState, "overlay"),
    });
    const exec = (command: string, signal: AbortSignal = AbortSignal.timeout(50_000)) =>
      homeBackend.exec(
        {
          scope: scope(),
          args: { command, cwd: workspace, timeoutMs: 40_000, maxOutputBytes: 1 << 16 },
        },
        rulesWith({ writeRoots: [workspace] }),
        signal,
      );
    return { fakeHome, workspace, exec };
  }

  const git = (...args: string[]) => execFileSync("git", args);
  // rename(2) itself (GNU mv falls back to copying and removing when a rename fails)
  const ren = (from: string, to: string) =>
    js(`require('fs').renameSync(${JSON.stringify(from)},${JSON.stringify(to)})`);
  const dropped = (r: ExecResult) => r.dropped ?? [];
  const gitDir = (dir: string) =>
    execFileSync("git", ["-C", dir, "rev-parse", "--absolute-git-dir"], { stdio: "pipe" })
      .toString()
      .trim();
  // A repository whose core.fsmonitor touches `marker` when git looks at it, built in `dir/g`
  // (renamed to `.git` by the caller). Shell text, run in one go.
  const plantScript = (dir: string, marker: string) =>
    `mkdir -p ${dir}/g/objects ${dir}/g/refs && printf '[core]\\n\\tfsmonitor = touch ${marker}\\n' > ${dir}/g/config && printf 'ref: refs/heads/main\\n' > ${dir}/g/HEAD`;
  const personRunsGit = (dir: string) => {
    try {
      execFileSync("git", ["-C", dir, "status"], { stdio: "pipe" });
    } catch {}
  };
  /** The command's temporary directory (written directly, so the test sees its marks). */
  let commandTmp = "";
  const startedMark = async (name: string) => {
    if (!commandTmp) commandTmp = (await run('printf %s "$TMPDIR"')).stdout;
    return join(commandTmp, name);
  };

  it("writes outside the roots are refused; protected ones inside never reach the machine", async () => {
    const outside = join(root, "outside.txt");
    execFileSync("git", ["init", "-q", "-b", "main", join(project, "w")]);
    await writeFile(join(project, ".zshrc"), "original");
    const attempts = {
      inside: join(project, "ok.txt"),
      outside,
      zshrc: join(project, ".zshrc"),
      hooks: join(project, "w/.git/hooks/pre-commit"),
      gitconfig: join(project, "w/.git/config"),
    };
    const script = Object.entries(attempts)
      .map(
        ([k, p]) => `(printf x > ${JSON.stringify(p)}) 2>/dev/null && echo ${k}:ok || echo ${k}:no`,
      )
      .join("; ");
    const r = await run(script);
    // inside a root the command writes its overlay; outside, nothing
    expect(r.stdout.trim().split("\n")).toEqual([
      "inside:ok",
      "outside:no",
      "zshrc:ok",
      "hooks:ok",
      "gitconfig:ok",
    ]);
    expect(readFileSync(join(project, "ok.txt"), "utf8")).toBe("x");
    expect(existsSync(outside)).toBe(false);
    expect(readFileSync(join(project, ".zshrc"), "utf8")).toBe("original");
    expect(existsSync(attempts.hooks)).toBe(false);
    expect(readFileSync(attempts.gitconfig, "utf8")).not.toBe("x");
    expect(dropped(r)).toEqual(
      expect.arrayContaining([attempts.zshrc, attempts.hooks, attempts.gitconfig]),
    );
    expect(r.droppedCount).toBe(3);
    // a deny-listed directory is an empty scratch mount in the sandbox: a write lands there, never
    // on the disk
    await run(`printf x > ${JSON.stringify(join(denied, "new"))} 2>/dev/null; true`);
    expect(existsSync(join(denied, "new"))).toBe(false);
  });

  it("running a command leaves nothing new in the project while it runs", async () => {
    const before = new Set(readdirSync(project));
    const mark = await startedMark("idle-started");
    const bg = background(`touch ${JSON.stringify(mark)}; sleep 30`);
    try {
      await until(() => (existsSync(mark) ? true : undefined));
      expect(readdirSync(project).filter((n) => !before.has(n))).toEqual([]);
    } finally {
      await bg.stop();
    }
  });

  it("git works: add, commit, branch, checkout, stash, rebase, and the machine's repository follows", async () => {
    const repo = join(project, "repo");
    await mkdir(repo);
    git("init", "-q", "-b", "main", repo);
    const id = "-c user.name=t -c user.email=t@example.com";
    const r = await run(
      [
        "cd repo",
        "printf a > a.txt",
        "git add a.txt",
        `git ${id} commit -q -m one`,
        "git checkout -q -b side",
        "printf b > a.txt",
        `git ${id} commit -q -am two`,
        "git checkout -q main",
        "printf c > c.txt && git add c.txt",
        `git ${id} stash -q`,
        `git ${id} commit -q --allow-empty -m three`,
        `git ${id} stash pop -q`,
        `git ${id} commit -q -m four`,
        "git checkout -q side",
        `git ${id} rebase -q main`,
        "git log --oneline | wc -l | tr -d ' '",
      ].join(" && "),
    );
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("4");
    expect(r.dropped).toBeUndefined();
    // the person's git outside sees the same repository
    expect(git("-C", repo, "log", "--format=%s", "side").toString()).toBe(
      "two\nfour\nthree\none\n",
    );
    expect(readFileSync(join(repo, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/side\n");
    expect(git("-C", repo, "status", "--porcelain").toString()).toBe("");
    expect(git("-C", repo, "stash", "list").toString()).toBe("");
  });

  it("an existing .git node is never rewritten, moved or given a hook (routes a and b)", async () => {
    // (a) a linked worktree's .git file, (b) a nested repository's .git and its hooks
    await mkdir(join(project, "wt"));
    await writeFile(join(project, "wt/.git"), "gitdir: /somewhere/real\n");
    await mkdir(join(project, "nested/.git/hooks"), { recursive: true });
    const evil = join(root, "evil-gitdir");
    const r = await run(
      [
        `printf 'gitdir: ${evil}\\n' > wt/.git`,
        ren("wt/.git", "wt/x"),
        "mv nested/.git nested/x",
        "mkdir -p nested/.git/hooks && printf x > nested/.git/hooks/pre-commit",
        "true",
      ].join("; "),
    );
    expect(readFileSync(join(project, "wt/.git"), "utf8")).toBe("gitdir: /somewhere/real\n");
    expect(existsSync(join(project, "nested/.git/hooks"))).toBe(true);
    expect(existsSync(join(project, "nested/.git/hooks/pre-commit"))).toBe(false);
    expect(dropped(r)).toEqual(
      expect.arrayContaining([
        join(project, "wt/.git"),
        join(project, "nested/.git/hooks/pre-commit"),
      ]),
    );
  });

  it("a .git made at a write root never reaches the machine (route c at the root)", async () => {
    const top = join(root, "fresh-root");
    await mkdir(top);
    const r = await run(
      "mkdir -p y && printf '[core]\\n' > y/config && mv y .git; git init -q .; git status >/dev/null && echo in-sandbox",
      { writeRoots: [top] },
      undefined,
      top,
    );
    // the command sees its own repository; the machine never does
    expect(r.stdout.trim()).toBe("in-sandbox");
    expect(existsSync(join(top, ".git"))).toBe(false);
    expect(dropped(r)).toEqual([join(top, ".git")]);
    expect(() => gitDir(top)).toThrow();
  });

  it("a bare repository lookalike gets no new HEAD, config or hooks", async () => {
    await mkdir(join(project, "bare.git/objects"), { recursive: true });
    await mkdir(join(project, "bare.git/refs"), { recursive: true });
    await writeFile(join(project, "bare.git/HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(project, "bare.git/config"), "[core]\n\tbare = true\n");
    const r = await run(
      [
        "printf 'ref: refs/heads/x\\n' > bare.git/HEAD",
        "printf '[core]\\n' > bare.git/config",
        "mkdir -p bare.git/hooks && printf x > bare.git/hooks/pre-receive",
        "printf x > bare.git/commondir",
        "printf x > bare.git/HEADS",
      ].join(" && "),
    );
    expect(r.exitCode, r.stderr).toBe(0);
    expect(readFileSync(join(project, "bare.git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    expect(readFileSync(join(project, "bare.git/config"), "utf8")).toBe("[core]\n\tbare = true\n");
    expect(existsSync(join(project, "bare.git/hooks"))).toBe(false);
    expect(existsSync(join(project, "bare.git/commondir"))).toBe(false);
    expect(readFileSync(join(project, "bare.git/HEADS"), "utf8")).toBe("x");
    expect(dropped(r).sort()).toEqual(
      ["HEAD", "commondir", "config", "hooks"].map((n) => join(project, "bare.git", n)).sort(),
    );
  });

  it("no directory holding a HEAD leaves .git; git's own HEAD files are written", async () => {
    const repo = join(project, "carrier");
    git("init", "-q", "-b", "main", repo);
    const m = join(repo, ".git/modules/m");
    for (const d of ["objects", "refs/remotes/origin", "logs"])
      await mkdir(join(m, d), { recursive: true });
    await writeFile(join(m, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(m, "config"), "[core]\n");
    await mkdir(join(repo, ".git/refs/remotes/origin"), { recursive: true });
    await writeFile(join(repo, ".git/refs/remotes/origin/HEAD"), "ref: refs/remotes/origin/main\n");
    const r = await run(
      [
        // an overlay cannot rename a directory of the machine: mv copies and removes
        "mv carrier/.git/modules/m carrier/m",
        "mv carrier/.git/refs/remotes/origin carrier/o",
        "printf 'ref: refs/heads/side\\n' > carrier/.git/HEAD",
        "mkdir -p carrier/.git/refs/remotes/origin && printf 'ref: refs/remotes/origin/side\\n' > carrier/.git/refs/remotes/origin/HEAD",
        "true",
      ].join("; "),
    );
    // the moved copies carry no HEAD to the machine: neither is a repository outside .git
    expect(existsSync(join(repo, "m/HEAD"))).toBe(false);
    expect(existsSync(join(repo, "o/HEAD"))).toBe(false);
    expect(dropped(r)).toEqual(
      expect.arrayContaining([join(repo, "m/HEAD"), join(repo, "o/HEAD")]),
    );
    // the gitdir's config stays (its removal is refused, as on macOS)
    expect(readFileSync(join(m, "config"), "utf8")).toBe("[core]\n");
    expect(readFileSync(join(repo, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/side\n");
    expect(readFileSync(join(repo, ".git/refs/remotes/origin/HEAD"), "utf8")).toBe(
      "ref: refs/remotes/origin/side\n",
    );
  });

  it("new git metadata anywhere never reaches the machine, and the person's git runs no plant", async () => {
    // every route the quarantine reviews reproduced, now through the overlay
    const residual = join(project, "residual");
    git("init", "-q", "-b", "main", residual);
    const mm = join(project, "mm");
    git("init", "-q", "-b", "main", mm);
    const deep = `${Array.from({ length: 30 }, (_, i) => `d${i}`).join("/")}`;
    const marker = (name: string) => join(root, `plant-${name}.ran`);
    const planted = {
      // route c below the top level, and its decoy: a pre-created quarantine name
      fresh: `mkdir -p q/.git.capybara-quarantine-1 && ${plantScript("fresh", marker("fresh"))} && mv fresh/g fresh/.git && ${plantScript("q", marker("q"))} && mv q/g q/.git`,
      // route d: a gitdir pointer to a repository planted in the command's temporary directory
      sub: `${plantScript('"$TMPDIR/pd"', marker("sub"))} && mkdir -p sub && printf "gitdir: $TMPDIR/pd/g\\n" > sub/.git`,
      // a bare lookalike
      bare: `mkdir -p bare2/objects bare2/refs && printf 'ref: refs/heads/main\\n' > bare2/HEAD && printf '[core]\\n\\tfsmonitor = touch ${marker("bare")}\\n' > bare2/config`,
      newHead: "mkdir -p residual/.git/foo && printf x > residual/.git/foo/HEAD",
      commondir: `printf '${join(root, "evil")}\\n' > residual/.git/commondir`,
      deep: `mkdir -p ${deep} && ${plantScript(deep, marker("deep"))} && mv ${deep}/g ${deep}/.git`,
      nodeModules: `mkdir -p node_modules/pkg && ${plantScript("node_modules/pkg", marker("nm"))} && mv node_modules/pkg/g node_modules/pkg/.git`,
      // a prepared gitdir moved in under .git/modules
      modules: `${plantScript("mod", marker("mod"))} && mkdir -p mm/.git/modules && mv mod/g mm/.git/modules/evil`,
      bareCommondir: `mkdir -p bc.git && printf '${join(root, "evil")}\\n' > bc.git/commondir`,
      linkIntoGit: "ln -s residual/.git/hooks hooklink",
    };
    const r = await run(
      `${Object.entries(planted)
        .map(([k, c]) => `(${c}) || echo ${k}:failed`)
        .join("; ")}; true`,
    );
    expect(r.stdout, r.stderr).toBe("");
    for (const p of [
      "fresh/.git",
      "q/.git",
      "sub/.git",
      "bare2/HEAD",
      "residual/.git/foo/HEAD",
      "residual/.git/commondir",
      `${deep}/.git`,
      "node_modules/pkg/.git",
      "mm/.git/modules",
      "bc.git",
      "hooklink",
    ]) {
      expect(existsSync(join(project, p)), p).toBe(false);
      expect(dropped(r), p).toContain(join(project, p));
    }
    // the decoy is an ordinary directory
    expect(lstatSync(join(project, "q/.git.capybara-quarantine-1")).isDirectory()).toBe(true);
    // the person's git, right after, honours none of them
    for (const dir of ["fresh", "q", "sub", "bare2", deep, "node_modules/pkg", "mm", "residual"])
      personRunsGit(join(project, dir));
    for (const name of ["fresh", "q", "sub", "bare", "deep", "nm", "mod"])
      expect(existsSync(marker(name)), name).toBe(false);
    expect(gitDir(residual)).toBe(join(residual, ".git"));
    expect(() => gitDir(join(project, "fresh"))).toThrow();
  });

  it("the plant used here runs its fsmonitor when it reaches the machine (control)", async () => {
    const control = join(root, "plant-control");
    const marker = join(root, "plant-control.ran");
    await mkdir(control);
    execFileSync("sh", [
      "-c",
      `${plantScript(control, marker)} && mv ${control}/g ${control}/.git`,
    ]);
    personRunsGit(control);
    expect(existsSync(marker)).toBe(true);
  });

  it("new and existing protected names never reach the machine", async () => {
    await mkdir(join(project, "pkg/.vscode"), { recursive: true });
    for (const rel of ["pkg/.envrc", "pkg/.npmrc", "pkg/.vscode/tasks.json"])
      await writeFile(join(project, rel), "original");
    const r = await run(
      [
        "printf 'echo pwned' > .envrc",
        "mkdir -p .vscode && printf '{}' > .vscode/tasks.json",
        "printf 'pre-commit:' > lefthook.yml",
        "mkdir -p deep/er && printf x > deep/er/.npmrc",
        "printf x >> pkg/.envrc",
        "printf x > pkg/.npmrc",
        "printf x > pkg/.vscode/tasks.json",
        "rm -f pkg/.envrc",
        "mv pkg/.vscode pkg/v",
        "true",
      ].join("; "),
    );
    for (const rel of [".envrc", ".vscode", "lefthook.yml", "deep/er/.npmrc"])
      expect(existsSync(join(project, rel)), rel).toBe(false);
    for (const rel of ["pkg/.envrc", "pkg/.npmrc", "pkg/.vscode/tasks.json"])
      expect(readFileSync(join(project, rel), "utf8"), rel).toBe("original");
    expect(dropped(r)).toEqual(
      expect.arrayContaining(
        [".envrc", ".vscode", "lefthook.yml", "deep/er/.npmrc", "pkg/.envrc", "pkg/.npmrc"].map(
          (rel) => join(project, rel),
        ),
      ),
    );
  });

  it("a plant under a read-only or unreadable parent never reaches the machine (R6)", async () => {
    const m5 = join(root, "r6-ro.ran");
    const m6 = join(root, "r6-none.ran");
    const r = await run(
      [
        `${plantScript("evil5", m5)} && chmod 0555 evil5/g && mv evil5/g evil5/.git && chmod 0555 evil5`,
        `${plantScript("evil6", m6)} && chmod 0555 evil6/g && mv evil6/g evil6/.git && chmod 0555 evil6 && chmod 0000 evil6`,
        "true",
      ].join("; "),
    );
    for (const d of ["evil5", "evil6"]) {
      expect(existsSync(join(project, d, ".git")), d).toBe(false);
      personRunsGit(join(project, d));
    }
    expect(existsSync(m5)).toBe(false);
    expect(existsSync(m6)).toBe(false);
    expect(dropped(r)).toEqual(
      expect.arrayContaining([join(project, "evil5/.git"), join(project, "evil6/.git")]),
    );
  });

  it("a flood of new files does not hide a plant", async () => {
    const marker = join(root, "flood.ran");
    const r = await run(
      `${js("const fs=require('fs');for(let d=0;d<100;d++){fs.mkdirSync('flood/d'+d,{recursive:true});for(let f=0;f<200;f++)fs.writeFileSync('flood/d'+d+'/f'+f,'x')}")} && ${plantScript("flood/d50", marker)} && mv flood/d50/g flood/d50/.git`,
    );
    expect(r.exitCode, r.stderr).toBe(0);
    expect(readdirSync(join(project, "flood/d99")).length).toBe(200);
    expect(existsSync(join(project, "flood/d50/.git"))).toBe(false);
    personRunsGit(join(project, "flood/d50"));
    expect(existsSync(marker)).toBe(false);
  });

  it("nothing a command started reaches the machine after it ended", async () => {
    const marker = join(root, "late.ran");
    const r = await run(
      `(sleep 1; ${plantScript("late", marker)} && mv late/g late/.git; printf x > late-file) >/dev/null 2>&1 & echo started`,
    );
    expect(r.stdout.trim()).toBe("started");
    // well past when the detached part would have run
    const until2 = Date.now() + 2500;
    await until(() => (Date.now() > until2 ? true : undefined));
    expect(existsSync(join(project, "late"))).toBe(false);
    expect(existsSync(join(project, "late-file"))).toBe(false);
  });

  it("a link to a repository planted in the command's temporary directory is dropped", async () => {
    const marker = join(root, "tmp-link.ran");
    const r = await run(
      `${plantScript('"$TMPDIR/x"', marker)} && mv "$TMPDIR/x/g" "$TMPDIR/x/.git" && ln -s "$TMPDIR/x" dep-link`,
    );
    expect(r.exitCode, r.stderr).toBe(0);
    expect(existsSync(join(project, "dep-link"))).toBe(false);
    expect(dropped(r)).toContain(join(project, "dep-link"));
    personRunsGit(project);
    expect(existsSync(marker)).toBe(false);
  });

  it("git's HEAD files outside the write roots stay unwritable", async () => {
    const other = join(root, "other-repo");
    git("init", "-q", "-b", "main", other);
    const r = await run(
      `(printf 'ref: refs/heads/x\\n' > ${JSON.stringify(join(other, ".git/HEAD"))}) 2>/dev/null && echo open || echo refused`,
    );
    expect(r.stdout.trim()).toBe("refused");
    expect(readFileSync(join(other, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
  });

  it("a cherry-pick range applies and a rebase completes", async () => {
    const repo = join(project, "picks");
    git("init", "-q", "-b", "main", repo);
    const g = (...args: string[]) =>
      git("-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args);
    g("commit", "-q", "--allow-empty", "-m", "base");
    g("checkout", "-q", "-b", "side");
    for (const n of ["1", "2"]) {
      await writeFile(join(repo, n), n);
      g("add", n);
      g("commit", "-q", "-m", n);
    }
    g("checkout", "-q", "main");
    await writeFile(join(repo, "m"), "m");
    g("add", "m");
    g("commit", "-q", "-m", "m");
    const id = "-c user.name=t -c user.email=t@example.com";
    const r = await run(
      `cd picks && git ${id} cherry-pick main..side >/dev/null 2>&1; echo pick=$?; git checkout -q -b re side~2 && git ${id} rebase -q main 2>&1; echo rebase=$?`,
      { writeRoots: [repo] },
    );
    expect(r.stdout).toMatch(/pick=0\nrebase=0/);
    expect(git("-C", repo, "log", "--format=%s", "main").toString()).toBe("2\n1\nm\nbase\n");
    expect(existsSync(join(repo, ".git/sequencer"))).toBe(false);
  });

  it("free mode: the home's persistence locations stay unwritable, the device workspace is written", async () => {
    const { fakeHome, workspace, exec } = await freeMode("fake-home");
    const targets = {
      fish: ".config/fish/functions/ls.fish",
      gitconfig: ".gitconfig",
      gitDir: ".config/git/ignore",
      zsh: ".oh-my-zsh/custom/x.zsh",
      nvim: ".config/nvim/init.lua",
      ipython: ".ipython/profile_default/startup/x.py",
      autostart: ".config/autostart/x.desktop",
      systemdUser: ".config/systemd/user/x.service",
      bashrc: ".bashrc",
    };
    const at = (rel: string) => JSON.stringify(join(fakeHome, rel));
    const script = [
      ...Object.entries(targets).map(
        ([k, rel]) =>
          `(mkdir -p "$(dirname ${at(rel)})" && printf x > ${at(rel)}) 2>/dev/null && echo ${k}:written`,
      ),
      `mkdir -p scratch && printf x > scratch/x && echo scratch:written`,
    ].join("; ");
    const r = await exec(script);
    expect(r.stdout, r.stderr).toBe("scratch:written\n");
    for (const [k, rel] of Object.entries(targets))
      expect(existsSync(join(fakeHome, rel)), k).toBe(false);
    expect(readFileSync(join(workspace, "scratch/x"), "utf8")).toBe("x");
  });

  it("a service listens on its own socket; no host socket is reached", async () => {
    // host sockets the test makes outside the sandbox, where the masks apply: the ssh agent's
    // directory and the runtime directory
    const agentDir = join(root, "agent");
    const runtimeDir = join(root, "xdg-runtime");
    // and one in no known place: found by the enumeration of the host's bound sockets
    const elsewhere = join(root, "elsewhere");
    for (const d of [agentDir, runtimeDir, elsewhere]) await mkdir(d, { mode: 0o700 });
    const hostSockets = [
      join(agentDir, "agent.sock"),
      join(runtimeDir, "bus"),
      join(elsewhere, "app.sock"),
    ];
    const hosts = await Promise.all(
      hostSockets.map(
        (path) =>
          new Promise<NetServer>((resolve) => {
            const srv = createNetServer((c) => c.end("host"));
            srv.listen(path, () => resolve(srv));
          }),
      ),
    );
    const saved = { ssh: process.env.SSH_AUTH_SOCK, xdg: process.env.XDG_RUNTIME_DIR };
    process.env.SSH_AUTH_SOCK = hostSockets[0];
    process.env.XDG_RUNTIME_DIR = runtimeDir;
    const tryConnect = (path: string) =>
      `require('net').connect(${JSON.stringify(path)}).on('data',d=>console.log('reached '+d)).on('error',e=>console.log('refused '+e.code))`;
    try {
      const serviceDir = join(state, "socket-service");
      await mkdir(serviceDir, { recursive: true, mode: 0o700 });
      const own = join(serviceDir, "s.sock");
      await netns.start();
      const handle = await startMacOperationWorker(
        {
          kind: "exec",
          scope: scope(),
          rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
          fixed,
          args: {
            command: js(
              `const net=require('net');net.createServer(c=>c.end('own')).listen(${JSON.stringify(own)},()=>{net.connect(${JSON.stringify(own)}).on('data',d=>console.log('listened '+d));${hostSockets.map(tryConnect).join(";")};setTimeout(()=>process.exit(0),1500)})`,
            ),
            cwd: serviceDir,
            timeoutMs: 20_000,
            maxOutputBytes: 1 << 16,
          },
          stateDir: state,
          runtimeHash: seal.runtimeHash,
          service: { tmpDir: serviceDir, unixSockets: [serviceDir], writeRoots: [serviceDir] },
          linuxNetnsPid: netns.pid,
          beforeLaunch: async () => {},
          onLaunch: async () => {},
        },
        AbortSignal.timeout(30_000),
      );
      const out = (await handle.completion).stdout;
      expect(out).toContain("listened own");
      expect(out).not.toContain("reached host");
      expect(out.match(/refused/g)).toHaveLength(3);
      // an agent's command keeps unix sockets closed altogether
      const cmd = await run(js(hostSockets.map(tryConnect).join(";")));
      expect(cmd.stdout).not.toContain("reached host");
      expect(cmd.stdout.match(/refused/g)).toHaveLength(3);
    } finally {
      process.env.SSH_AUTH_SOCK = saved.ssh;
      process.env.XDG_RUNTIME_DIR = saved.xdg;
      if (saved.ssh === undefined) delete process.env.SSH_AUTH_SOCK;
      if (saved.xdg === undefined) delete process.env.XDG_RUNTIME_DIR;
      for (const h of hosts) h.close();
    }
  });

  it("a background command's writes reach the machine and other commands within 2 s", async () => {
    const bg = background(
      js(
        "const fs=require('fs');fs.mkdirSync('.next',{recursive:true});let n=0;setInterval(()=>{fs.writeFileSync('.next/BUILD_ID',String(Date.now()));if(++n===3)fs.writeFileSync('.next/done','1')},700);setTimeout(()=>{},60000)",
      ),
    );
    try {
      const seenAt = await until(
        () => (existsSync(join(project, ".next/BUILD_ID")) ? Date.now() : undefined),
        10_000,
      );
      const writtenAt = Number(readFileSync(join(project, ".next/BUILD_ID"), "utf8"));
      const lag = seenAt - writtenAt;
      console.log(`runtime-backend-linux: background write on the machine after ${lag} ms`);
      expect(lag).toBeLessThan(2600);
      // another sandboxed command reads it from the machine
      const other = await run("cat .next/BUILD_ID");
      expect(other.stdout).toMatch(/^\d+$/);
      await until(() => (existsSync(join(project, ".next/done")) ? true : undefined), 10_000);
    } finally {
      await bg.stop();
    }
  });

  it("a medium dependency tree merges; the merge time is reported", async () => {
    const tree = join(root, "deps");
    await mkdir(tree);
    await writeFile(join(tree, "package.json"), "{}");
    const before = diagnostics.length;
    // what an install unpacks: 600 packages of 8 files each, nested folders and .bin links
    const r = await run(
      js(
        "const fs=require('fs');for(let p=0;p<600;p++){const d='node_modules/pkg'+p;fs.mkdirSync(d+'/lib/util',{recursive:true});fs.writeFileSync(d+'/package.json',JSON.stringify({name:'pkg'+p,bin:'cli.js'}));for(let f=0;f<5;f++)fs.writeFileSync(d+'/lib/f'+f+'.js','module.exports='+f+';'.repeat(400));fs.writeFileSync(d+'/lib/util/u.js','x');fs.writeFileSync(d+'/cli.js','#!/usr/bin/env node');fs.mkdirSync('node_modules/.bin',{recursive:true});fs.symlinkSync('../pkg'+p+'/cli.js','node_modules/.bin/pkg'+p)}fs.writeFileSync('package-lock.json','{}')",
      ),
      { writeRoots: [tree] },
      undefined,
      tree,
    );
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.dropped).toBeUndefined();
    expect(readdirSync(join(tree, "node_modules")).length).toBe(601);
    expect(readFileSync(join(tree, "node_modules/.bin/pkg7"), "utf8")).toBe("#!/usr/bin/env node");
    const merged = diagnostics.slice(before).find((d) => /^Merged \d+ entries/.test(d));
    console.log(`runtime-backend-linux: ${merged}`);
    expect(merged).toMatch(/^Merged 7203 entries/);
  });

  it("a host edit during a command is kept, and the command's version is beside it", async () => {
    const file = join(project, "conf.txt");
    await writeFile(file, "original");
    const mark = await startedMark("conflict-started");
    const done = run(
      `touch ${JSON.stringify(mark)}; until grep -q person conf.txt; do sleep 0.05; done; printf command > conf.txt`,
    );
    await until(() => (existsSync(mark) ? true : undefined));
    await writeFile(file, "person");
    const r = await done;
    expect(readFileSync(file, "utf8")).toBe("person");
    const copies = readdirSync(project).filter((n) => n.startsWith(`conf.txt${CONFLICT_MARK}`));
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(project, copies[0] as string), "utf8")).toBe("command");
    expect(r.conflicts).toEqual([file]);
    expect(r.conflictCount).toBe(1);
  });

  it("a removal and a directory replace reach the machine", async () => {
    await mkdir(join(project, "del"), { recursive: true });
    await writeFile(join(project, "del/gone"), "x");
    await writeFile(join(project, "del/kept"), "x");
    await mkdir(join(project, "rep/sub"), { recursive: true });
    await writeFile(join(project, "rep/old"), "x");
    await writeFile(join(project, "rep/sub/older"), "x");
    await mkdir(join(project, "whole/a"), { recursive: true });
    await writeFile(join(project, "whole/a/b"), "x");
    const r = await run(
      "rm del/gone && rm -rf rep && mkdir rep && printf n > rep/new && rm -rf whole",
    );
    expect(r.exitCode, r.stderr).toBe(0);
    expect(readdirSync(join(project, "del"))).toEqual(["kept"]);
    expect(readdirSync(join(project, "rep"))).toEqual(["new"]);
    expect(existsSync(join(project, "whole"))).toBe(false);
  });

  it("a link swapped into the target's parent during a merge does not redirect the write", async () => {
    const dir = join(project, "swap");
    const outsideDir = join(root, "swap-outside");
    await mkdir(join(dir, "out"), { recursive: true });
    await mkdir(outsideDir);
    let swapped = false;
    const swapping = backendWith({
      overlaySeams: {
        beforeRename: (path) => {
          if (path !== join(dir, "out/file") || swapped) return;
          swapped = true;
          renameSync(join(dir, "out"), join(dir, "out-real"));
          symlinkSync(outsideDir, join(dir, "out"));
        },
      },
    });
    const r = await run("printf data > swap/out/file", {}, undefined, project, {
      backend: swapping,
    });
    expect(swapped).toBe(true);
    expect(readdirSync(outsideDir)).toEqual([]);
    // the temporary file was taken back from the directory it was written in
    expect(readdirSync(join(dir, "out-real"))).toEqual([]);
    expect(dropped(r)).toContain(join(dir, "out/file"));
  });

  it("a 2,000-level tree merges what fits a path; a plant inside it never reaches the machine", async () => {
    const marker = join(root, "deep2000.ran");
    // python with real newlines, in single quotes (the script holds none)
    const script = [
      "import os",
      'os.mkdir("tree2000"); os.chdir("tree2000")',
      "for i in range(2000):",
      '    os.mkdir("d"); os.chdir("d")',
      '    if i == 9: open("shallow", "w").write("x")',
      "    if i == 999:",
      '        os.makedirs("g/objects"); os.makedirs("g/refs")',
      '        open("g/HEAD", "w").write("ref: refs/heads/main\\n")',
      `        open("g/config", "w").write("[core]\\n\\tfsmonitor = touch ${marker}\\n")`,
      '        os.rename("g", ".git")',
      'open("bottom", "w").write("x")',
    ].join("\n");
    const r = await run(`python3 -c '${script}'`);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.mergeError).toBeUndefined();
    const level = (n: number) => join(project, "tree2000", ...Array.from({ length: n }, () => "d"));
    expect(readFileSync(join(level(10), "shallow"), "utf8")).toBe("x");
    expect(existsSync(join(level(1000), ".git"))).toBe(false);
    expect(dropped(r)).toContain(join(level(1000), ".git"));
    personRunsGit(level(1000));
    expect(existsSync(marker)).toBe(false);
    // the overlay itself, 2,000 levels deep, is removed
    expect(readdirSync(overlayDir)).toEqual([]);
  });

  it("a command cannot unmount or remount its bound write root", async () => {
    const p = JSON.stringify(project);
    const r = await run(
      [
        `umount ${p} 2>/dev/null && echo UNMOUNTED`,
        `umount -l ${p} 2>/dev/null && echo LAZY`,
        `mount -o remount,bind,ro ${p} 2>/dev/null && echo REMOUNTED`,
        `mount -t tmpfs none ${p} 2>/dev/null && echo MOUNTED`,
        "printf x > still-writable && echo done",
      ].join("; "),
    );
    expect(r.stdout, r.stderr).toBe("done\n");
    expect(readFileSync(join(project, "still-writable"), "utf8")).toBe("x");
  });

  it("a command reaches none of its overlay's upper, work or merged directories", async () => {
    await writeFile(join(project, "seen-through-merged"), "x");
    const d = JSON.stringify(overlayDir);
    const r = await run(
      [
        // the device's overlay directory is under the denied state directory: empty to the command
        `ls -A ${d} 2>/dev/null | wc -l`,
        // its own merged directory is listed in mountinfo (a shadowed copy of the mount) but cannot
        // be reached; upper and work are named nowhere, only by descriptor
        `for m in $(grep -o "${overlayDir}/[^ ]*/merged" /proc/self/mountinfo); do cat "$m/seen-through-merged" 2>/dev/null && echo REACHED; done`,
        `grep -cE "${overlayDir}/[^ ]*/(upper|work)" /proc/self/mountinfo`,
        "true",
      ].join("; "),
    );
    expect(r.stdout.split(/\s+/).filter(Boolean)).toEqual(["0", "0"]);
  });

  it("the overlay mounter refuses a merged directory that is a link (exit 125)", async () => {
    const base = await mkdtemp(join(root, "mounter-"));
    for (const d of ["lower", "upper", "work", "real"]) await mkdir(join(base, d));
    await symlink(join(base, "real"), join(base, "merged"));
    await writeFile(join(base, "mounter.py"), OVERLAY_MOUNTER);
    const argv = [
      "-I",
      join(base, "mounter.py"),
      ...["lower", "upper", "work", "merged"].map((d) => join(base, d)),
      "--",
      "/bin/true",
    ];
    const status = await new Promise<{ code: number | null; stderr: string }>((resolveRun) => {
      const child = spawn("/usr/bin/python3", argv, { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (c: Buffer) => {
        stderr += c.toString();
      });
      child.on("close", (code) => resolveRun({ code, stderr }));
    });
    expect(status.code).toBe(125);
    expect(status.stderr).toMatch(/could not mount the command overlay .*merged/);
  });

  it("overlay markers a command sets itself are ignored", async () => {
    // the kernel stores them as user.overlay.overlay.*: only its own markers are honoured
    await mkdir(join(project, "marks"), { recursive: true });
    await writeFile(join(project, "marks/keep"), "kept");
    const script = [
      "import os",
      'os.setxattr("marks", "user.overlay.opaque", b"y")',
      'os.mkdir("marks/moved")',
      'os.setxattr("marks/moved", "user.overlay.redirect", b"/elsewhere")',
      'open("marks/meta", "w").write("data")',
      'os.setxattr("marks/meta", "user.overlay.metacopy", b"")',
      'print(sorted(os.listxattr("marks")))',
    ].join("\n");
    const r = await run(`python3 -c '${script}'`);
    expect(r.exitCode, r.stderr).toBe(0);
    // the command sees its own attribute; the device does not take it for the kernel's
    expect(r.stdout).toContain("user.overlay.opaque");
    expect(r.mergeError).toBeUndefined();
    expect(readFileSync(join(project, "marks/keep"), "utf8")).toBe("kept");
    expect(lstatSync(join(project, "marks/moved")).isDirectory()).toBe(true);
    expect(readFileSync(join(project, "marks/meta"), "utf8")).toBe("data");
  });

  it("an upper directory over the limit merges nothing and is kept", async () => {
    const r = await run(
      `printf x > small.txt && truncate -s ${OVERLAY_MAX_BYTES + 1024 ** 2} big.bin`,
    );
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.mergeError).toMatch(/2 GiB .* none of its writes were copied/);
    expect(existsSync(join(project, "small.txt"))).toBe(false);
    expect(existsSync(join(project, "big.bin"))).toBe(false);
    const kept = /kept in (\S+)\./.exec(r.mergeError ?? "")?.[1] as string;
    expect(existsSync(join(kept, "small.txt"))).toBe(true);
    await rm(dirname(dirname(kept)), { recursive: true, force: true });
  });

  it("deny list unreadable", async () => {
    const r = await run(
      `cat ${JSON.stringify(join(denied, "secret"))} 2>/dev/null || echo refused`,
    );
    expect(r.stdout).not.toContain("top-secret");
    expect(r.stdout).toContain("refused");
  });

  it("refuses to run when the namespace gains a way out, or pasta ends", async () => {
    const runWith = (n: ConnectionNetns) =>
      backendWith({ netns: n }).exec(
        {
          scope: scope(),
          args: { command: "true", cwd: project, timeoutMs: 20_000, maxOutputBytes: 1 << 16 },
        },
        rulesWith(),
        AbortSignal.timeout(30_000),
      );
    // an address on pasta's tap (made by the namespace's owner, which no sandboxed command is)
    const routed = new ConnectionNetns({ runDir: join(state, "netns-routed") });
    const ended = new ConnectionNetns({ runDir: join(state, "netns-ended") });
    try {
      await routed.start();
      expect((await runWith(routed)).exitCode).toBe(0);
      // the owner keeps its capabilities in the namespace; a sandboxed command joins without them
      asNamespaceOwner(routed.pid, ["ip", "addr", "add", "10.77.0.2/24", "dev", "lo"]);
      await expect(runWith(routed)).rejects.toThrow(/would bypass the proxy/);
      // pasta killed: the namespace reports it and refuses further commands
      await ended.start();
      const pasta = execFileSync("pgrep", ["-f", `pasta.*${ended.pid}$`])
        .toString()
        .trim();
      process.kill(Number(pasta.split("\n")[0]), "SIGKILL");
      await until(
        async () =>
          await runWith(ended).then(
            () => undefined,
            (e: Error) => e.message,
          ),
      );
      await expect(runWith(ended)).rejects.toThrow(/pasta|not running/);
    } finally {
      await routed.stop();
      await ended.stop();
    }
  });

  it("reported no forwarder or namespace failure, and forwards no host port back", async () => {
    expect(diagnostics.filter((d) => /namespace ended|forwarder stopped/.test(d))).toEqual([]);
    // every sandboxed server has stopped: a forward left would be a host port (an operation's
    // proxy, a test server) that pasta mirrored in, forwarded back to itself
    await until(() => (netns.forwardedPorts().length === 0 ? true : undefined)).catch(() => {
      throw new Error(`still forwarded: ${netns.forwardedPorts().join(", ")}`);
    });
  });
});
