import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, get, type Server } from "node:http";
import {
  createConnection,
  createServer as createNetServer,
  type Server as NetServer,
} from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExecNetworkReport,
  ExecResult,
  OperationRules,
  SandboxOperationScope,
} from "@capybara-hq/plugin-sdk";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionNetns } from "../src/exec/linux-netns.js";

import {
  LinuxQuarantine,
  linuxQuarantine,
  QUARANTINE_MARK,
  quarantinable,
  watchCap,
} from "../src/exec/linux-quarantine.js";
import { boundSocketPaths } from "../src/exec/linux-service-sockets.js";
import { startMacOperationWorker } from "../src/exec/operation-worker.js";
import { createRuntimeBackend, type RuntimeBackend } from "../src/exec/runtime-backend.js";
import { SANDBOX_NO_PROXY } from "../src/exec/runtime-config.js";
import { linuxNamespaceProblems, sandboxAvailability } from "../src/exec/sandbox-check.js";
import { type FixedRules, fixedRules } from "../src/rules/fixed.js";
import { removeTempParent, testDeviceId } from "./mac-temp-parent.js";
import { sealWorkspaceRuntime } from "./runtime-seal.js";

// Linux and WSL2 run every sandboxed command through sandbox-runtime (bubblewrap) inside the
// connection's one network namespace (device model simplification design, §6.1; the phase 1 plan's
// "Linux loopback spike"): real bwrap, real pasta, real proxy.

const linux = process.platform === "linux";
const availability = linux ? sandboxAvailability() : undefined;
const missing = availability && !availability.ok ? availability.reason : undefined;
const required = process.env.CAPYBARA_TEST_REQUIRE_LINUX_SANDBOX === "1";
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
const servers: Server[] = [];
const diagnostics: string[] = [];

beforeAll(async () => {
  if (!ready) return;
  Object.assign(seal, await sealWorkspaceRuntime());
  root = await realpath(await mkdtemp(join(tmpdir(), "cap-rt-linux-")));
  project = join(root, "project");
  home = join(root, "home");
  denied = join(root, "denied");
  state = join(root, "state");
  for (const d of [project, home, denied, state]) await mkdir(d, { mode: 0o700 });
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
  backend = createRuntimeBackend({
    fixed,
    stateDir: state,
    runtimeHash: seal.runtimeHash,
    netns,
  });
});
afterAll(async () => {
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
): Promise<ExecResult> {
  return backend.exec(
    { scope: scope(), args: { command, cwd, timeoutMs: 40_000, maxOutputBytes: 1 << 16 } },
    rulesWith(over),
    signal,
  );
}

/** A long-lived sandboxed command (the kernel's managed background exec), stopped by `stop()`. */
function background(command: string) {
  const stop = new AbortController();
  const done = run(command, {}, stop.signal).catch((e: unknown) => e);
  return {
    async stop() {
      stop.abort();
      await done;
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

describe.runIf(linux && required && missing !== undefined)("Linux sandbox is required", () => {
  it("has its dependencies", () => {
    throw new Error(`CAPYBARA_TEST_REQUIRE_LINUX_SANDBOX=1 but ${missing}`);
  });
});

describe("Linux dependency check", () => {
  const probe = (over: Partial<Record<string, string | undefined>> = {}) => ({
    which: (n: string) => (over[`which:${n}`] === "" ? undefined : `/usr/bin/${n}`),
    pastaAccepts: () =>
      over.help === undefined ? { ok: true, output: "" } : { ok: false, output: over.help },
    sysctl: (p: string) => over[p],
    osRelease: () => "",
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
});

describe("Linux protection helpers", () => {
  it("caps inotify watches at a quarter of the per-user limit", () => {
    expect(watchCap("65536")).toBe(16384);
    expect(watchCap("8192")).toBe(2048);
    expect(watchCap(undefined)).toBe(2048);
  });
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
  it("folds git names on a root that ignores case", () => {
    const r = "/r";
    expect(quarantinable(r, "/r/sub/.GIT", true)).toBe(true);
    expect(quarantinable(r, "/r/sub/.GIT", false)).toBe(false);
    expect(quarantinable(r, "/r/bare/Head", true)).toBe(true);
    expect(quarantinable(r, "/r/bare/Head", false)).toBe(false);
    expect(quarantinable(r, "/r/x/.Git/HEAD", true)).toBe(false);
    expect(quarantinable(r, "/r/x/CommonDir", true)).toBe(true);
    // protected names are matched in any case everywhere, but not inside dependency trees
    expect(quarantinable(r, "/r/pkg/.ENVRC", false)).toBe(true);
    expect(quarantinable(r, "/r/node_modules/x/.envrc", false)).toBe(false);
    expect(quarantinable(r, "/r/node_modules/a/b/c/d/e/f/g/.git", false)).toBe(true);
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

  /** A backend in free mode: the write root is a home of its own (fixed rules for that home). */
  async function freeMode(name: string) {
    const fakeHome = join(root, name);
    await mkdir(fakeHome);
    const homeState = join(root, `${name}-state`);
    await mkdir(homeState, { mode: 0o700 });
    const homeBackend = createRuntimeBackend({
      fixed: fixedRules({
        home: fakeHome,
        stateDir: join(fakeHome, "capybara-device"),
        connectionDir: join(fakeHome, "capybara-device/connections/x"),
        otherConnectionDirs: [],
      }),
      stateDir: homeState,
      runtimeHash: seal.runtimeHash,
      netns,
    });
    const exec = (command: string, signal: AbortSignal = AbortSignal.timeout(50_000)) =>
      homeBackend.exec(
        {
          scope: scope(),
          args: { command, cwd: fakeHome, timeoutMs: 40_000, maxOutputBytes: 1 << 16 },
        },
        rulesWith({ writeRoots: [fakeHome] }),
        signal,
      );
    return { fakeHome, exec };
  }

  it("a running command keeps its denies when an earlier command ends", async () => {
    // free mode: an absent home startup file is denied through a placeholder the earlier
    // command's wrap made; removing it when that command ends would lift the later one's deny
    const { fakeHome, exec } = await freeMode("race-home");
    const profile = join(fakeHome, ".bash_profile");
    const first = exec("sleep 2");
    await new Promise((r) => setTimeout(r, 700));
    const later = exec(
      "for i in $(seq 1 16); do (printf x > .bash_profile) 2>/dev/null && { echo wrote; exit 0; }; sleep 0.25; done; echo refused",
    );
    await first;
    expect((await later).stdout.trim()).toBe("refused");
    // once no command runs, no placeholder is left
    expect(existsSync(profile)).toBe(false);
  });

  it("writes refused outside roots and in existing protected paths", async () => {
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
    expect(r.stdout.trim().split("\n")).toEqual([
      "inside:ok",
      "outside:no",
      "zshrc:no",
      "hooks:no",
      "gitconfig:no",
    ]);
    expect(existsSync(outside)).toBe(false);
    expect(readFileSync(join(project, ".zshrc"), "utf8")).toBe("original");
    // a deny-listed directory is an empty scratch mount in the sandbox: a write lands there, never
    // on the disk
    await run(`printf x > ${JSON.stringify(join(denied, "new"))} 2>/dev/null; true`);
    expect(existsSync(join(denied, "new"))).toBe(false);
  });

  it("running a command leaves no placeholder in the project", async () => {
    const before = new Set(readdirSync(project));
    const bg = background("sleep 3");
    try {
      // the command runs: its wrap is done
      await new Promise((r) => setTimeout(r, 1500));
      const during = readdirSync(project).filter((n) => !before.has(n));
      expect(during).toEqual([]);
    } finally {
      await bg.stop();
    }
  });

  const git = (...args: string[]) => execFileSync("git", args);
  // rename(2) itself: GNU mv falls back to copying and removing when a rename fails, which would
  // test the copy (a residual: a new HEAD outside .git), not the move
  const ren = (from: string, to: string) =>
    js(`require('fs').renameSync(${JSON.stringify(from)},${JSON.stringify(to)})`);
  const outcome = (tries: Record<string, string>) =>
    Object.entries(tries)
      .map(([k, c]) => `(${c}) 2>/dev/null && echo ${k}:open || echo ${k}:refused`)
      .join("; ");

  it("git keeps working beneath an existing .git: add, commit, branch, checkout", async () => {
    const repo = join(project, "repo");
    await mkdir(repo);
    git("init", "-q", "-b", "main", repo);
    const r = await run(
      [
        "cd repo",
        "printf a > a.txt",
        "git add a.txt",
        "git -c user.name=t -c user.email=t@example.com commit -q -m one",
        "git checkout -q -b side",
        "printf b > a.txt",
        "git -c user.name=t -c user.email=t@example.com commit -q -am two",
        "git checkout -q main",
        "git log --oneline --all | wc -l | tr -d ' '",
      ].join(" && "),
    );
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("2");
    expect(readFileSync(join(repo, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
  });

  it("an existing .git node is never rewritten or moved (hook routes a and b)", async () => {
    // (a) a linked worktree's .git file, (b) a nested repository's .git and its hooks
    await mkdir(join(project, "wt"));
    await writeFile(join(project, "wt/.git"), "gitdir: /somewhere/real\n");
    await mkdir(join(project, "nested/.git/hooks"), { recursive: true });
    const evil = join(root, "evil-gitdir");
    const r = await run(
      outcome({
        a: `printf 'gitdir: ${evil}\\n' > wt/.git`,
        aMove: ren("wt/.git", "wt/x"),
        b: ren("nested/.git", "nested/x"),
        hooks: ren("nested/.git/hooks", "nested/h2"),
        hook: "printf x > nested/.git/hooks/pre-commit",
      }),
    );
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual([
      "a:refused",
      "aMove:refused",
      "b:refused",
      "hooks:refused",
      "hook:refused",
    ]);
    expect(readFileSync(join(project, "wt/.git"), "utf8")).toBe("gitdir: /somewhere/real\n");
    expect(existsSync(join(project, "nested/.git/hooks"))).toBe(true);
  });

  /** The quarantined siblings of `path` (renamed aside with the mark). */
  const quarantinedAs = (path: string) =>
    readdirSync(dirname(path)).filter((n) => n.startsWith(`${basename(path)}${QUARANTINE_MARK}`));

  it("a .git made at a write root is moved aside (hook route c at the root)", async () => {
    const top = join(root, "fresh-root");
    await mkdir(top);
    const r = await run(
      "mkdir -p y && printf '[core]\\n' > y/config && mv y .git; sleep 0.3; printf 'gitdir: /x\\n' > .git; sleep 0.3; git init -q .; true",
      { writeRoots: [top] },
      undefined,
      top,
    );
    expect(r.quarantined, r.stderr).toContain(join(top, ".git"));
    expect(existsSync(join(top, ".git"))).toBe(false);
    expect(quarantinedAs(join(top, ".git")).length).toBeGreaterThan(0);
    expect(() =>
      execFileSync("git", ["-C", top, "rev-parse", "--git-dir"], { stdio: "pipe" }),
    ).toThrow();
  });

  it("an existing bare-repository lookalike keeps its HEAD and config", async () => {
    await mkdir(join(project, "bare/objects"), { recursive: true });
    await mkdir(join(project, "bare/refs"), { recursive: true });
    await writeFile(join(project, "bare/HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(project, "bare/config"), "[core]\n\tbare = true\n");
    const r = await run(
      outcome({
        HEAD: "printf 'ref: refs/heads/x\\n' > bare/HEAD",
        config: "printf '[core]\\n' > bare/config",
        hooks: "mkdir -p bare/hooks && printf x > bare/hooks/pre-commit",
        HEADS: "printf x > bare/HEADS",
      }),
    );
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual([
      "HEAD:refused",
      "config:refused",
      "hooks:open",
      "HEADS:open",
    ]);
    expect(readFileSync(join(project, "bare/HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    // an absent internal made beside the HEAD is moved aside
    expect(existsSync(join(project, "bare/hooks"))).toBe(false);
    expect(r.quarantined).toContain(join(project, "bare/hooks"));
  });

  it("no directory holding a HEAD leaves .git; git's own HEAD files stay writable", async () => {
    const repo = join(project, "carrier");
    git("init", "-q", "-b", "main", repo);
    const m = join(repo, ".git/modules/m");
    for (const d of ["objects", "refs/remotes/origin", "logs"])
      await mkdir(join(m, d), { recursive: true });
    await writeFile(join(m, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(m, "config"), "[core]\n");
    await mkdir(join(repo, ".git/refs/remotes/origin"), { recursive: true });
    await writeFile(join(repo, ".git/refs/remotes/origin/HEAD"), "ref: refs/remotes/origin/main\n");
    await mkdir(join(repo, ".git/logs"), { recursive: true });
    await writeFile(join(repo, ".git/logs/HEAD"), "");
    const r = await run(
      outcome({
        module: ren("carrier/.git/modules/m", "carrier/m"),
        modules: ren("carrier/.git/modules", "carrier/mm"),
        remote: ren("carrier/.git/refs/remotes/origin", "carrier/o"),
        logs: ren("carrier/.git/logs", "carrier/l"),
        refs: ren("carrier/.git/refs", "carrier/r"),
        moduleConfig: "printf x > carrier/.git/modules/m/config",
        ownHead: "printf 'ref: refs/heads/main\\n' > carrier/.git/HEAD",
        remoteHead:
          "printf 'ref: refs/remotes/origin/main\\n' > carrier/.git/refs/remotes/origin/HEAD",
      }),
    );
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual([
      "module:refused",
      "modules:refused",
      "remote:refused",
      "logs:refused",
      "refs:refused",
      "moduleConfig:refused",
      "ownHead:open",
      "remoteHead:open",
    ]);
    expect(existsSync(join(m, "HEAD"))).toBe(true);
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

  it("new git metadata below the top level is moved aside before git runs again", async () => {
    // hook routes c and d in a subdirectory, a new bare lookalike's HEAD, a new HEAD inside .git,
    // a commondir made in an existing .git: bubblewrap cannot refuse a name that did not exist,
    // so the device moves each aside, by the latest when the command ends
    await mkdir(join(project, "fresh"), { recursive: true });
    await mkdir(join(project, "sub"), { recursive: true });
    const repo = join(project, "residual");
    git("init", "-q", "-b", "main", repo);
    const evil = join(root, "evil-gitdir");
    const r = await run(
      outcome({
        c: "mkdir -p fresh/y && printf '[core]\\n' > fresh/y/config && mv fresh/y fresh/.git",
        d: `printf 'gitdir: ${evil}\\n' > sub/.git`,
        bare: "mkdir -p bare2/objects bare2/refs && printf 'ref: refs/heads/main\\n' > bare2/HEAD",
        newHead: "mkdir -p residual/.git/foo && printf x > residual/.git/foo/HEAD",
        commondir: `printf '${evil}\\n' > residual/.git/commondir`,
      }),
    );
    const planted = [
      join(project, "fresh/.git"),
      join(project, "sub/.git"),
      join(project, "bare2/HEAD"),
      join(repo, ".git/foo/HEAD"),
      join(repo, ".git/commondir"),
    ];
    for (const p of planted) {
      expect(existsSync(p), p).toBe(false);
      expect(quarantinedAs(p).length, p).toBeGreaterThan(0);
      expect(r.quarantined, p).toContain(p);
    }
    // git right after the command: no planted repository is honoured
    const gitDir = (dir: string) =>
      execFileSync("git", ["-C", dir, "rev-parse", "--absolute-git-dir"], { stdio: "pipe" })
        .toString()
        .trim();
    expect(() => gitDir(join(project, "fresh"))).toThrow();
    expect(() => gitDir(join(project, "sub"))).toThrow();
    expect(() => gitDir(join(project, "bare2"))).toThrow();
    expect(gitDir(repo)).toBe(join(repo, ".git"));
  });

  it("new files under protected names in the project are moved aside", async () => {
    const r = await run(
      "printf 'echo pwned' > .envrc; mkdir -p .vscode && printf '{}' > .vscode/tasks.json; printf 'pre-commit:' > lefthook.yml; mkdir -p deep/er && printf x > deep/er/.npmrc; true",
    );
    for (const rel of [".envrc", ".vscode", "lefthook.yml", "deep/er/.npmrc"]) {
      const p = join(project, rel);
      expect(existsSync(p), rel).toBe(false);
      expect(quarantinedAs(p).length, rel).toBeGreaterThan(0);
    }
    expect(r.quarantined).toEqual(
      expect.arrayContaining([join(project, ".envrc"), join(project, "lefthook.yml")]),
    );
  });

  it("the watcher moves new git metadata aside while the command still runs", async () => {
    const quarantinedHere: string[] = [];
    const watched = createRuntimeBackend({
      fixed,
      stateDir: state,
      runtimeHash: seal.runtimeHash,
      netns,
      onQuarantine: (path) => quarantinedHere.push(path),
    });
    const stop = new AbortController();
    const done = watched
      .exec(
        {
          scope: scope(),
          args: {
            command: "sleep 1; mkdir -p live && printf 'gitdir: /x\\n' > live/.git; sleep 20",
            cwd: project,
            timeoutMs: 40_000,
            maxOutputBytes: 1 << 16,
          },
        },
        rulesWith(),
        stop.signal,
      )
      .catch((e: unknown) => e);
    try {
      await until(() => (quarantinedHere.includes(join(project, "live/.git")) ? true : undefined));
      expect(existsSync(join(project, "live/.git"))).toBe(false);
    } finally {
      stop.abort();
      await done;
    }
  });

  it("free mode: the home's persistence locations are refused, the rest is writable", async () => {
    const { fakeHome, exec } = await freeMode("fake-home");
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
      scratch: "scratch/x",
    };
    const script = Object.entries(targets)
      .map(
        ([k, rel]) =>
          `(mkdir -p "$(dirname ${JSON.stringify(join(fakeHome, rel))})" && printf x > ${JSON.stringify(join(fakeHome, rel))}) 2>/dev/null && echo ${k}:ok || echo ${k}:no`,
      )
      .join("; ");
    const r = await exec(script);
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual([
      "fish:no",
      "gitconfig:no",
      "gitDir:no",
      "zsh:no",
      "nvim:no",
      "ipython:no",
      "autostart:no",
      "systemdUser:no",
      "bashrc:no",
      "scratch:ok",
    ]);
    for (const [k, rel] of Object.entries(targets))
      if (k !== "scratch") expect(existsSync(join(fakeHome, rel)), k).toBe(false);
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

  it("existing protected names below the top level are held in place", async () => {
    await mkdir(join(project, "pkg/.vscode"), { recursive: true });
    for (const rel of ["pkg/.envrc", "pkg/.npmrc", "pkg/.vscode/tasks.json"])
      await writeFile(join(project, rel), "original");
    const r = await run(
      outcome({
        envrc: "printf x >> pkg/.envrc",
        npmrc: "printf x > pkg/.npmrc",
        tasks: "printf x > pkg/.vscode/tasks.json",
        rmEnvrc: "rm -f pkg/.envrc && test ! -e pkg/.envrc",
        moveVscode: ren("pkg/.vscode", "pkg/v"),
      }),
    );
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual([
      "envrc:refused",
      "npmrc:refused",
      "tasks:refused",
      "rmEnvrc:refused",
      "moveVscode:refused",
    ]);
    for (const rel of ["pkg/.envrc", "pkg/.npmrc", "pkg/.vscode/tasks.json"])
      expect(readFileSync(join(project, rel), "utf8"), rel).toBe("original");
  });

  it("a repository at any depth, inside node_modules too, is held", async () => {
    const deep = join(project, "node_modules/a/b/c/d/e/f/g/dep");
    await mkdir(deep, { recursive: true });
    git("init", "-q", "-b", "main", deep);
    const rel = "node_modules/a/b/c/d/e/f/g/dep/.git";
    const r = await run(
      outcome({
        hook: `printf x > ${rel}/hooks/pre-commit`,
        config: `printf x >> ${rel}/config`,
        move: ren(rel, `${rel}-moved`),
      }),
    );
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual([
      "hook:refused",
      "config:refused",
      "move:refused",
    ]);
    expect(existsSync(join(deep, ".git/hooks/pre-commit"))).toBe(false);
  });

  it("a root whose index does not finish in time refuses the command, then runs later", async () => {
    const big = join(root, "big");
    await mkdir(big);
    for (let i = 0; i < 40; i++)
      for (let j = 0; j < 40; j++) await mkdir(join(big, `d${i}`, `e${j}`), { recursive: true });
    const hurried = createRuntimeBackend({
      fixed,
      stateDir: state,
      runtimeHash: seal.runtimeHash,
      netns,
      protectBudgetMs: 1,
    });
    const runIn = (b: RuntimeBackend) =>
      b.exec(
        {
          scope: scope(),
          args: { command: "true", cwd: big, timeoutMs: 20_000, maxOutputBytes: 1 << 16 },
        },
        rulesWith({ writeRoots: [big] }),
        AbortSignal.timeout(30_000),
      );
    await expect(runIn(hurried)).rejects.toThrow(
      /The Linux sandbox is still listing the git metadata and protected files under .*big \(\d+ directories so far\).*approve a narrower directory/,
    );
    // the listing went on: with the default budget the next command runs
    expect((await runIn(backend)).exitCode).toBe(0);
  });

  it("an unfinished post-command check is reported in the exec result", async () => {
    const grow = join(root, "grow");
    await mkdir(grow);
    const runIn = (b: RuntimeBackend, command: string) =>
      b.exec(
        {
          scope: scope(),
          args: { command, cwd: grow, timeoutMs: 30_000, maxOutputBytes: 1 << 16 },
        },
        rulesWith({ writeRoots: [grow] }),
        AbortSignal.timeout(40_000),
      );
    // indexed and live first; then a budget shorter than the wait for the watcher's last events
    expect((await runIn(backend, "true")).quarantineIncomplete).toBeUndefined();
    const hurried = createRuntimeBackend({
      fixed,
      stateDir: state,
      runtimeHash: seal.runtimeHash,
      netns,
      protectBudgetMs: 1,
    });
    const r = await runIn(hurried, "mkdir -p d{1..20}/e{1..50}");
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.quarantineIncomplete).toBe(true);
  });

  // A repository whose core.fsmonitor touches `marker` when git looks at it, built in `dir/g`
  // (renamed to `.git` by the caller). Shell text, run in one go.
  const plantScript = (dir: string, marker: string) =>
    `mkdir -p ${dir}/g/objects ${dir}/g/refs && printf '[core]\\n\\tfsmonitor = touch ${marker}\\n' > ${dir}/g/config && printf 'ref: refs/heads/main\\n' > ${dir}/g/HEAD`;
  const personRunsGit = (dir: string) => {
    try {
      execFileSync("git", ["-C", dir, "status"], { stdio: "pipe" });
    } catch {}
  };

  it("the plant used below runs its fsmonitor when nothing moves it aside (control)", async () => {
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

  /** A separate index and quarantine over `roots`, for host-side races run in one go. */
  async function hostQuarantine(roots: string[], q = new LinuxQuarantine()) {
    for (const r of roots) await mkdir(r, { recursive: true });
    await q.prepare(roots);
    return { q, lease: q.begin(roots, []) };
  }

  it("a read-only parent does not keep a planted .git (R6, deterministic)", async () => {
    const r6 = join(root, "r6");
    const marker = join(root, "r6.ran");
    const { lease } = await hostQuarantine([r6]);
    // all of it before the device handles a single event: the parent is read-only by then
    execFileSync("sh", [
      "-c",
      `cd ${r6} && ${plantScript("evil", marker)} && chmod 0555 evil/g && mv evil/g evil/.git && chmod 0555 evil`,
    ]);
    await lease.end();
    expect(existsSync(join(r6, "evil/.git"))).toBe(false);
    expect(lease.quarantined).toContain(join(r6, "evil/.git"));
    expect(lease.incomplete).toBe(false);
    personRunsGit(join(r6, "evil"));
    expect(existsSync(marker)).toBe(false);
  });

  it("a read-only parent does not keep a planted .git (R6, through the sandbox)", async () => {
    const marker = join(root, "r6-sandbox.ran");
    const r = await run(
      `${plantScript("evil6", marker)} && chmod 0555 evil6/g && mv evil6/g evil6/.git && chmod 0555 evil6; chmod 0000 evil6 2>/dev/null; true`,
    );
    // the person gives the directory its rights back and runs git there
    execFileSync("chmod", ["-R", "u+rwx", join(project, "evil6")]);
    expect(existsSync(join(project, "evil6/.git"))).toBe(false);
    personRunsGit(join(project, "evil6"));
    expect(existsSync(marker)).toBe(false);
    expect(r.quarantined, r.stderr).toContain(join(project, "evil6/.git"));
  });

  it("a parent swapped for a link does not keep a planted .git", async () => {
    const sw = join(root, "swap");
    const marker = join(root, "swap.ran");
    const { lease } = await hostQuarantine([sw]);
    execFileSync("sh", [
      "-c",
      `cd ${sw} && ${plantScript("evil", marker)} && mv evil/g evil/.git && mv evil real && ln -s real evil`,
    ]);
    await lease.end();
    expect(existsSync(join(sw, "real/.git"))).toBe(false);
    personRunsGit(join(sw, "evil"));
    expect(existsSync(marker)).toBe(false);
  });

  it("a link to a repository planted in another writable place reaches nothing", async () => {
    // the command's temporary directory is watched too: a repository planted there and linked
    // into the project is moved aside
    const proj = join(root, "linkproj");
    const tmpPlace = join(root, "linktmp");
    const marker = join(root, "link.ran");
    const { lease } = await hostQuarantine([proj, tmpPlace]);
    execFileSync("sh", [
      "-c",
      `cd ${tmpPlace} && ${plantScript("x", marker)} && mv x/g x/.git && ln -s ${tmpPlace}/x ${proj}/dep`,
    ]);
    await lease.end();
    expect(existsSync(join(tmpPlace, "x/.git"))).toBe(false);
    personRunsGit(join(proj, "dep"));
    expect(existsSync(marker)).toBe(false);
  });

  it("a repository planted in the command's temporary directory and linked in is moved aside", async () => {
    const marker = join(root, "tmp-link.ran");
    const r = await run(
      `${plantScript('"$TMPDIR/x"', marker)} && mv "$TMPDIR/x/g" "$TMPDIR/x/.git" && ln -s "$TMPDIR/x" dep-link; true`,
    );
    expect(r.exitCode, r.stderr).toBe(0);
    personRunsGit(join(project, "dep-link"));
    expect(existsSync(marker)).toBe(false);
    expect((r.quarantined ?? []).some((p) => p.endsWith("/x/.git"))).toBe(true);
  });

  it("a path that cannot be moved aside fails the root closed until it is gone", async () => {
    const fc = join(root, "failclosed");
    const failures: string[] = [];
    const stubborn = new LinuxQuarantine(undefined, undefined, () => {
      throw Object.assign(new Error("refused"), { code: "EPERM" });
    });
    await mkdir(fc);
    await stubborn.prepare([fc]);
    const lease = stubborn.begin([fc], [], undefined, [], (t) => failures.push(t));
    await mkdir(join(fc, "x/.git"), { recursive: true });
    await lease.end();
    expect(lease.incomplete).toBe(true);
    expect(failures[0]).toMatch(/could not move aside .*x\/\.git \(EPERM\)/);
    await expect(stubborn.prepare([fc])).rejects.toThrow(
      /no sandboxed command runs under .* until it is gone/,
    );
    await rm(join(fc, "x/.git"), { recursive: true });
    await expect(stubborn.prepare([fc])).resolves.toBeDefined();
  });

  it("the person's git init while no command runs stays theirs (R5)", async () => {
    const mine = join(project, "mine");
    await mkdir(mine);
    // a command lists the project again if it is not live; then the watcher keeps it current and
    // indexes the new repository with its contents
    await run("true");
    expect(linuxQuarantine.isLive(project)).toBe(true);
    git("init", "-q", "-b", "main", mine);
    await new Promise((r) => setTimeout(r, 1200));
    const r = await run("cd mine && git status --porcelain >/dev/null && echo ok");
    expect(r.stdout.trim(), r.stderr).toBe("ok");
    expect(r.quarantined ?? []).toEqual([]);
    expect(existsSync(join(mine, ".git/config"))).toBe(true);
    expect(existsSync(join(mine, ".git/hooks"))).toBe(true);
  });

  it("a command on a live 50k-directory tree costs under 300 ms more than on a tiny one", async () => {
    const big = join(root, "big50k");
    const tiny = join(root, "tiny");
    await mkdir(big);
    await mkdir(tiny);
    execFileSync("bash", ["-c", `cd ${big} && mkdir -p d{1..50}/e{1..1000}`]);
    const warm = createRuntimeBackend({
      fixed,
      stateDir: state,
      runtimeHash: seal.runtimeHash,
      netns,
      protectBudgetMs: 120_000,
    });
    const once = async (dir: string, b: RuntimeBackend = backend) => {
      const t0 = Date.now();
      const r = await b.exec(
        {
          scope: scope(),
          args: { command: "true", cwd: dir, timeoutMs: 20_000, maxOutputBytes: 1 << 16 },
        },
        rulesWith({ writeRoots: [dir] }),
        AbortSignal.timeout(150_000),
      );
      expect(r.exitCode, r.stderr).toBe(0);
      return Date.now() - t0;
    };
    // first use lists and watches the tree once
    const first = await once(big, warm);
    await once(tiny);
    expect(linuxQuarantine.isLive(big)).toBe(true);
    const median = async (dir: string) => {
      const t = [await once(dir), await once(dir), await once(dir)].sort((a, b) => a - b);
      return t[1] as number;
    };
    const bigMs = await median(big);
    const tinyMs = await median(tiny);
    console.log(
      `runtime-backend-linux: 50k-directory tree: first command ${first} ms, then ${bigMs} ms against ${tinyMs} ms on a tiny tree`,
    );
    expect(bigMs - tinyMs).toBeLessThan(300);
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
      createRuntimeBackend({
        fixed,
        stateDir: state,
        runtimeHash: seal.runtimeHash,
        netns: n,
      }).exec(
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
      execFileSync("nsenter", [
        "--preserve-credentials",
        "--keep-caps",
        "--user",
        "--net",
        "-t",
        String(routed.pid),
        "ip",
        "addr",
        "add",
        "10.77.0.2/24",
        "dev",
        "lo",
      ]);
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
