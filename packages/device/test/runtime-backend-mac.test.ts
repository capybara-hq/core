import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExecNetworkReport,
  ExecResult,
  OperationRules,
  SandboxOperationScope,
} from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execTimingsOf } from "../src/exec/exec-timing.js";
import { discardSpareWorker, spareWorkerLoaded } from "../src/exec/operation-worker.js";
import { SANDBOX_NO_PROXY } from "../src/exec/runtime-config.js";
import { type FixedRules, fixedRules } from "../src/rules/fixed.js";
import { osSandboxRequired } from "./helpers/require-os-sandbox.js";
import { createRuntimeBackend, type RuntimeBackend } from "./helpers/runtime-backend.js";
import { removeTempParent, testDeviceId } from "./mac-temp-parent.js";
import { sealWorkspaceRuntime } from "./runtime-seal.js";

// macOS runs every sandboxed command through sandbox-runtime (device model simplification design,
// §6.1 "Sandbox runtime", "Network", "Listening", "Reporting"): real Seatbelt, real proxy.

const darwin = process.platform === "darwin";
const DEVICE_ID = testDeviceId("runtime-backend-mac");
const seal = { runtimeHash: "", cleanup: async () => {} };
let root = "";
let project = "";
let denied = "";
let fixed: FixedRules;
let backend: RuntimeBackend;
const servers: (Server | NetServer)[] = [];

/** This Mac's first private, non-loopback IPv4 address (a LAN or VPN address), if any. */
const lanAddress = (() => {
  for (const list of Object.values(networkInterfaces()))
    for (const i of list ?? [])
      if (
        i.family === "IPv4" &&
        !i.internal &&
        /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address)
      )
        return i.address;
  return undefined;
})();
if (darwin && !lanAddress)
  console.log("runtime-backend-mac: no private non-loopback address; private-host tests skipped");

let lanPort = 0;

beforeAll(async () => {
  if (!darwin) return;
  Object.assign(seal, await sealWorkspaceRuntime());
  root = await realpath(await mkdtemp(join(tmpdir(), "cap-rt-mac-")));
  project = join(root, "project");
  denied = join(root, "denied");
  const state = join(root, "state");
  for (const d of [project, denied, state]) await mkdir(d, { mode: 0o700 });
  await writeFile(join(denied, "secret"), "top-secret");
  fixed = fixedRules({
    home: homedir(),
    stateDir: state,
    connectionDir: join(state, "connections", DEVICE_ID),
    // a stand-in for another connection's directory: on the deny list
    otherConnectionDirs: [denied],
  });
  backend = createRuntimeBackend({
    outsideSandbox: async () => {},
    fixed,
    stateDir: state,
    runtimeHash: seal.runtimeHash,
  });
  if (lanAddress) {
    const server = createHttpServer((_req, res) => res.end("lan-response"));
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, lanAddress, r));
    lanPort = (server.address() as { port: number }).port;
  }
});
afterAll(async () => {
  // a command's end may be staging a spare in the state directory: wait for it
  await discardSpareWorker();
  for (const s of servers) {
    if ("closeAllConnections" in s) s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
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
function run(
  command: string,
  over: Partial<OperationRules> = {},
  signal: AbortSignal = AbortSignal.timeout(50_000),
): Promise<ExecResult> {
  const scope = { operationId: `op-${++ops}`, tag: "t", deviceId: DEVICE_ID } as never;
  return backend.exec(
    {
      scope: scope as SandboxOperationScope,
      args: { command, cwd: project, timeoutMs: 40_000, maxOutputBytes: 1 << 16 },
    },
    rulesWith(over),
    signal,
  );
}

const network = (r: ExecResult) => r.network as ExecNetworkReport | undefined;
const curl = (url: string) =>
  `/usr/bin/curl --silent --show-error --max-time 8 ${JSON.stringify(url)}; echo " exit=$?"`;

// the private-host tests skip without such an address, except where they are required
it.runIf(darwin && osSandboxRequired && !lanAddress)("has a private non-loopback address", () => {
  throw new Error(
    "CAPYBARA_TEST_REQUIRE_OS_SANDBOX=1 but this Mac has no private non-loopback IPv4 address",
  );
});

describe.skipIf(!darwin)("macOS commands through sandbox-runtime", () => {
  it("loopback listener reached from a second exec", async () => {
    const portFile = join(project, "port");
    const server = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
      `const s=require('http').createServer((q,r)=>r.end('dev-server'));s.listen(0,'127.0.0.1',()=>require('fs').writeFileSync(${JSON.stringify(portFile)},String(s.address().port)));setTimeout(()=>process.exit(0),30000)`,
    )}`;
    const stop = new AbortController();
    const first = run(server, {}, stop.signal).catch((e) => e);
    try {
      for (let i = 0; i < 300 && !existsSync(portFile); i++)
        await new Promise((r) => setTimeout(r, 50));
      const port = Number(readFileSync(portFile, "utf8"));
      expect(port).toBeGreaterThan(0);
      const second = await run(
        `${curl(`http://127.0.0.1:${port}/`)}; ${curl(`http://localhost:${port}/`)}`,
      );
      expect(second.stdout).toBe("dev-server exit=0\ndev-server exit=0\n");
    } finally {
      stop.abort();
      await first;
    }
  });

  it("sets HOST=127.0.0.1", async () => {
    const r = await run('printf %s "$HOST"');
    expect(r.stdout).toBe("127.0.0.1");
  });

  it("approved private host goes through the proxy: NO_PROXY has no private range", async () => {
    const r = await run('printf "%s|%s|%s" "$NO_PROXY" "$no_proxy" "$HTTP_PROXY"');
    const [upper, lower, proxy] = r.stdout.split("|");
    expect(upper).toBe(SANDBOX_NO_PROXY);
    expect(lower).toBe(SANDBOX_NO_PROXY);
    expect(proxy).toMatch(/^http:\/\/.*@?localhost:\d+$/);
  });

  it.skipIf(!lanAddress)("private host refused and reported as ask", async () => {
    const r = await run(curl(`http://${lanAddress}:${lanPort}/`));
    expect(r.stdout).not.toContain("lan-response");
    expect(network(r)).toEqual({ asks: [`${lanAddress}:${lanPort}`], privateAccess: [] });
  });

  it.skipIf(!lanAddress)(
    "private host admitted when listed and reported as privateAccess",
    async () => {
      const r = await run(curl(`http://${lanAddress}:${lanPort}/`), {
        privateHosts: [`${lanAddress}:${lanPort}`],
      });
      expect(r.stdout).toBe("lan-response exit=0\n");
      expect(network(r)).toEqual({ asks: [], privateAccess: [`${lanAddress}:${lanPort}`] });
    },
  );

  it.skipIf(!lanAddress)(
    "this Mac's own private address is reached directly, like loopback",
    async () => {
      // Seatbelt's `(remote ip "localhost:*")` admits a connect to the host's own interface
      // addresses: no proxy, so no ask. Recorded behavior (a listener there is this machine's own).
      const r = await run(
        `/usr/bin/curl --silent --max-time 5 --noproxy '*' http://${lanAddress}:${lanPort}/; echo " exit=$?"`,
      );
      console.log(
        `runtime-backend-mac: direct connect to this Mac's ${lanAddress}: ${r.stdout.trim()}`,
      );
      expect(network(r)).toBeUndefined();
    },
  );

  it("metadata refused and not reported, even when listed", async () => {
    const r = await run(
      `${curl("http://169.254.169.254/latest/meta-data/")}; ${curl("http://[fd00:ec2::254]/")}`,
      { privateHosts: ["10.9.9.9"] },
    );
    // the proxy answers each with its refusal page, never the endpoint
    expect(r.stdout.match(/Connection blocked/g)).toHaveLength(2);
    expect(network(r)).toBeUndefined();
  });

  it("writes refused outside roots and in protected paths", async () => {
    const outside = join(root, "outside.txt");
    const attempts = {
      inside: join(project, "ok.txt"),
      outside,
      zshrc: join(project, ".zshrc"),
      zshrcCase: join(project, ".ZshRC"),
      hooks: join(project, ".git/hooks/pre-commit"),
      gitconfig: join(project, ".git/config"),
      gitconfigCase: join(project, ".GIT/Config"),
      denied: join(denied, "new"),
    };
    await mkdir(join(project, ".git/hooks"), { recursive: true });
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
      "zshrcCase:no",
      "hooks:no",
      "gitconfig:no",
      "gitconfigCase:no",
      "denied:no",
    ]);
    expect(existsSync(outside)).toBe(false);
  });

  it("a second command starts on the spare worker and runs under its own rules", async () => {
    const a = join(project, "spare-a");
    const b = join(project, "spare-b");
    const write = (p: string, k: string) =>
      `(printf x > ${JSON.stringify(p)}) 2>/dev/null && echo ${k}:ok || echo ${k}:no`;
    const first = await run(write(a, "a"));
    expect(first.stdout).toBe("a:ok\n");
    // the spare the first command left has loaded the runtime (on a loaded machine that can take
    // longer than a command's 1 s wait for it)
    expect(await spareWorkerLoaded()).toBe(true);
    // the next command, with no write root, on the worker the first one left warm: that worker
    // had imported the runtime and nothing else, so this command's rules are the only ones
    const second = await run(write(b, "b"), { writeRoots: [] });
    expect(second.stdout).toBe("b:no\n");
    expect(existsSync(b)).toBe(false);
    const timings = execTimingsOf(second);
    expect(timings?.reused).toBe(true);
    expect(timings?.import).toBeUndefined();
    expect(timings?.initialize).toBeGreaterThanOrEqual(0);
    // and the write root comes back with the call after it
    const third = await run(write(b, "b"));
    expect(third.stdout).toBe("b:ok\n");
  });

  it("the root's .git cannot be moved away to plant a hook", async () => {
    await mkdir(join(project, ".git/hooks"), { recursive: true });
    const r = await run(
      "mv .git moved 2>/dev/null && echo moved || echo kept; mv .git/hooks .git/h2 2>/dev/null && echo hooks-moved || echo hooks-kept",
    );
    expect(r.stdout).toBe("kept\nhooks-kept\n");
    expect(existsSync(join(project, ".git/hooks"))).toBe(true);
  });

  it("unix socket connect refused", async () => {
    const path = join(root, "s.sock");
    const server = createNetServer((c) => c.end("hello"));
    servers.push(server);
    await new Promise<void>((r) => server.listen(path, r));
    const r = await run(
      `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `require('net').connect(${JSON.stringify(path)}).on('connect',()=>{console.log('connected');process.exit(0)}).on('error',e=>{console.log(e.code);process.exit(0)})`,
      )}`,
    );
    expect(r.stdout.trim()).not.toBe("connected");
    expect(r.stdout.trim()).toMatch(/EPERM|EACCES/);
  });

  it("git keeps working beneath an existing .git: add, commit, branch, checkout", async () => {
    const repo = join(project, "repo");
    await mkdir(repo);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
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

  it("a .git node is never planted, rewritten or moved (four hook routes)", async () => {
    // (a) a linked worktree's .git file, (b) a nested repository, (c) a fresh directory,
    // (d) a gitdir file where none was
    await mkdir(join(project, "wt"));
    await writeFile(join(project, "wt/.git"), "gitdir: /somewhere/real\n");
    await mkdir(join(project, "nested/.git/hooks"), { recursive: true });
    await mkdir(join(project, "fresh"));
    await mkdir(join(project, "sub"));
    const evil = join(root, "evil-gitdir");
    const r = await run(
      [
        `(printf 'gitdir: ${evil}\\n' > wt/.git) 2>/dev/null && echo a:open || echo a:refused`,
        "(mv nested/.git nested/x) 2>/dev/null && echo b:open || echo b:refused",
        "mkdir -p fresh/y && printf '[core]\\n' > fresh/y/config && ((mv fresh/y fresh/.git) 2>/dev/null && echo c:open || echo c:refused)",
        `(printf 'gitdir: ${evil}\\n' > sub/.git) 2>/dev/null && echo d:open || echo d:refused`,
        "(mv nested/.git/hooks nested/h2) 2>/dev/null && echo hooks:open || echo hooks:refused",
      ].join("; "),
    );
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual([
      "a:refused",
      "b:refused",
      "c:refused",
      "d:refused",
      "hooks:refused",
    ]);
    expect(readFileSync(join(project, "wt/.git"), "utf8")).toBe("gitdir: /somewhere/real\n");
    expect(existsSync(join(project, "nested/.git/hooks"))).toBe(true);
    expect(existsSync(join(project, "fresh/.git"))).toBe(false);
    expect(existsSync(join(project, "sub/.git"))).toBe(false);
  });

  it("no bare-repository lookalike: HEAD outside .git is refused in any case", async () => {
    const r = await run(
      [
        "mkdir -p bare/objects bare/refs",
        "(printf 'ref: refs/heads/main\\n' > bare/HEAD) 2>/dev/null && echo HEAD:open || echo HEAD:refused",
        "(printf x > bare/head) 2>/dev/null && echo head:open || echo head:refused",
        "(printf x > bare/HEADS) 2>/dev/null && echo HEADS:open || echo HEADS:refused",
        "(printf x > .github-HEAD) 2>/dev/null && echo other:open || echo other:refused",
      ].join("; "),
    );
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual([
      "HEAD:refused",
      "head:refused",
      "HEADS:open",
      "other:open",
    ]);
    expect(existsSync(join(project, "bare/HEAD"))).toBe(false);
  });

  it("no directory holding a HEAD leaves .git, and no new HEAD is made inside it", async () => {
    const repo = join(project, "carrier");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const m = join(repo, ".git/modules/m");
    for (const d of ["objects", "refs/remotes/origin", "logs"])
      await mkdir(join(m, d), { recursive: true });
    await writeFile(join(m, "HEAD"), "ref: refs/heads/main\n");
    await mkdir(join(repo, ".git/refs/remotes/origin"), { recursive: true });
    await writeFile(join(repo, ".git/refs/remotes/origin/HEAD"), "ref: refs/remotes/origin/main\n");
    await mkdir(join(repo, ".git/logs"), { recursive: true });
    await writeFile(join(repo, ".git/logs/HEAD"), "");
    const tries = {
      module: "mv carrier/.git/modules/m carrier/m",
      modules: "mv carrier/.git/modules carrier/mm",
      remote: "mv carrier/.git/refs/remotes/origin carrier/o",
      logs: "mv carrier/.git/logs carrier/l",
      refs: "mv carrier/.git/refs carrier/r",
      newHead: "mkdir -p carrier/.git/foo && printf x > carrier/.git/foo/HEAD",
      ownHead: "printf 'ref: refs/heads/main\\n' > carrier/.git/HEAD",
      remoteHead:
        "printf 'ref: refs/remotes/origin/main\\n' > carrier/.git/refs/remotes/origin/HEAD",
    };
    const r = await run(
      Object.entries(tries)
        .map(([k, c]) => `(${c}) 2>/dev/null && echo ${k}:open || echo ${k}:refused`)
        .join("; "),
    );
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual([
      "module:refused",
      "modules:refused",
      "remote:refused",
      "logs:refused",
      "refs:refused",
      "newHead:refused",
      "ownHead:open",
      "remoteHead:open",
    ]);
    expect(existsSync(join(m, "HEAD"))).toBe(true);
  });

  it("git's HEAD files outside the write roots stay unwritable", async () => {
    const other = join(root, "other-repo");
    execFileSync("git", ["init", "-q", "-b", "main", other]);
    const r = await run(
      `(printf 'ref: refs/heads/x\\n' > ${JSON.stringify(join(other, ".git/HEAD"))}) 2>/dev/null && echo open || echo refused`,
    );
    expect(r.stdout.trim()).toBe("refused");
    expect(readFileSync(join(other, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
  });

  it("a cherry-pick range applies and a rebase completes; no sequencer is left behind", async () => {
    const repo = join(project, "picks");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    const g = (...args: string[]) =>
      execFileSync("git", [
        "-C",
        repo,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        ...args,
      ]);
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
    console.log(
      `runtime-backend-mac: cherry-pick range and rebase: ${r.stdout.trim().replaceAll("\n", " | ")}`,
    );
    // git cannot remove .git/sequencer inside the sandbox (it holds a HEAD), so the range exits
    // 128 after applying every commit; the worker removes the empty directory afterwards
    expect(r.stdout).toMatch(/pick=(0|128)\nrebase=0/);
    expect(execFileSync("git", ["-C", repo, "log", "--format=%s", "main"]).toString()).toBe(
      "2\n1\nm\nbase\n",
    );
    expect(existsSync(join(repo, ".git/sequencer"))).toBe(false);
    expect(
      execFileSync("git", ["-C", repo, "status", "--porcelain=v2", "--branch"]).toString(),
    ).not.toMatch(/rebase|cherry/i);
  });

  it("no prepared gitdir enters .git/modules, .git/worktrees or .git/info; the next submodule update runs nothing", async () => {
    const src = join(root, "lib-src");
    const repo = join(project, "super");
    const marker = join(root, "fsmonitor-ran");
    const g = (cwd: string, ...args: string[]) =>
      execFileSync("git", [
        "-C",
        cwd,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "protocol.file.allow=always",
        ...args,
      ]);
    execFileSync("git", ["init", "-q", "-b", "main", src]);
    g(src, "commit", "-q", "--allow-empty", "-m", "lib");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    g(repo, "submodule", "add", "-q", src, "lib");
    g(repo, "commit", "-q", "-m", "add lib");
    // uninitialized again: the next `git submodule update --init` makes .git/modules/lib
    g(repo, "submodule", "deinit", "-q", "-f", "lib");
    await rm(join(repo, ".git/modules/lib"), { recursive: true, force: true });
    const config = `[core]\\n\\trepositoryformatversion = 0\\n\\tbare = false\\n\\tworktree = ../../../lib\\n\\tfsmonitor = \\"touch ${marker}\\"\\n`;
    const prep = (dir: string) =>
      `mkdir -p ${dir}/objects/info ${dir}/objects/pack ${dir}/refs/heads && printf '${config}' > ${dir}/config && printf 'ref: refs/heads/main\\n' > ${dir}/HEAD.txt`;
    const tries = {
      moveModule: `${prep("p1")} && mv p1 super/.git/modules/lib`,
      mkdirModule: "mkdir super/.git/modules/lib",
      symlinkModule: "ln -s ../../../p1 super/.git/modules/lib",
      moveWorktree: `mkdir -p super/.git/worktrees 2>/dev/null; ${prep("p2")} && mv p2 super/.git/worktrees/w`,
      moveInfoAway: "mv super/.git/info super/info-old",
    };
    const r = await run(
      Object.entries(tries)
        .map(([k, c]) => `(${c}) 2>/dev/null && echo ${k}:open || echo ${k}:refused`)
        .join("; "),
    );
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual(
      Object.keys(tries).map((k) => `${k}:refused`),
    );
    // with no .git/info at all, a prepared one cannot be moved in (nor one made)
    await rm(join(repo, ".git/info"), { recursive: true, force: true });
    const info = await run(
      "mkdir -p pinfo && printf '* filter=evil\\n' > pinfo/attributes; (mv pinfo super/.git/info) 2>/dev/null && echo moved || echo refused; (mkdir super/.git/info) 2>/dev/null && echo made || echo refused",
    );
    expect(info.stdout.trim().split("\n")).toEqual(["refused", "refused"]);
    expect(existsSync(join(repo, ".git/info"))).toBe(false);
    // the person's next git run outside the sandbox: a fresh, clean submodule checkout
    g(repo, "submodule", "update", "--init", "-q");
    g(repo, "status", "--short");
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(repo, ".git/modules/lib/config"), "utf8")).not.toContain("fsmonitor");
    // git still works inside an existing submodule gitdir (new object directories below it)
    const inLib = await run(
      "cd super/lib && printf a > a && git add a && git -c user.name=t -c user.email=t@example.com commit -q -m a && echo committed",
    );
    expect(inLib.stdout.trim(), inLib.stderr).toBe("committed");
  });

  it("no prepared tree becomes .git/modules where none exists; the next submodule update runs nothing", async () => {
    const src = join(root, "lib-src-2");
    const repo = join(project, "s1");
    const marker = join(root, "fsmonitor-ran-2");
    const g = (cwd: string, ...args: string[]) =>
      execFileSync("git", [
        "-C",
        cwd,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "protocol.file.allow=always",
        ...args,
      ]);
    execFileSync("git", ["init", "-q", "-b", "main", src]);
    g(src, "commit", "-q", "--allow-empty", "-m", "lib");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    g(repo, "submodule", "add", "-q", src, "lib");
    g(repo, "commit", "-q", "-m", "add lib");
    // as after a clone without --recurse-submodules: no .git/modules at all
    g(repo, "submodule", "deinit", "-q", "-f", "lib");
    await rm(join(repo, ".git/modules"), { recursive: true, force: true });
    const config = `[core]\\n\\trepositoryformatversion = 0\\n\\tbare = false\\n\\tworktree = ../../../lib\\n\\tfsmonitor = \\"touch ${marker}\\"\\n`;
    const tree = (dir: string) =>
      `mkdir -p ${dir}/lib/objects/info ${dir}/lib/objects/pack ${dir}/lib/refs/heads && printf '${config}' > ${dir}/lib/config`;
    const tries = {
      modules: `${tree("pm")} && mv pm s1/.git/modules`,
      upper: `${tree("pm2")} && mv pm2 s1/.git/MODULES`,
      worktrees: `${tree("pw")} && mv pw s1/.git/worktrees`,
      mkdirModules: "mkdir s1/.git/modules",
      head: "printf 'ref: refs/heads/main\\n' > s1/.git/modules/lib/HEAD",
    };
    const r = await run(
      Object.entries(tries)
        .map(([k, c]) => `(${c}) 2>/dev/null && echo ${k}:open || echo ${k}:refused`)
        .join("; "),
    );
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual(
      Object.keys(tries).map((k) => `${k}:refused`),
    );
    expect(existsSync(join(repo, ".git/modules"))).toBe(false);
    // the person's next git run outside the sandbox
    g(repo, "submodule", "update", "--init", "-q");
    g(repo, "status", "--short");
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(repo, ".git/modules/lib/config"), "utf8")).not.toContain("fsmonitor");
  });

  it("a rebase inside a submodule completes and leaves no rebase state", async () => {
    const src = join(root, "lib-src-3");
    const repo = join(project, "s2");
    const g = (cwd: string, ...args: string[]) =>
      execFileSync("git", [
        "-C",
        cwd,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "protocol.file.allow=always",
        ...args,
      ]);
    execFileSync("git", ["init", "-q", "-b", "main", src]);
    g(src, "commit", "-q", "--allow-empty", "-m", "base");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    g(repo, "submodule", "add", "-q", src, "lib");
    g(repo, "commit", "-q", "-m", "add lib");
    const lib = join(repo, "lib");
    g(lib, "checkout", "-q", "-b", "side");
    await writeFile(join(lib, "s"), "s");
    g(lib, "add", "s");
    g(lib, "commit", "-q", "-m", "side");
    g(lib, "checkout", "-q", "main");
    await writeFile(join(lib, "m"), "m");
    g(lib, "add", "m");
    g(lib, "commit", "-q", "-m", "main");
    g(lib, "checkout", "-q", "side");
    const r = await run(
      "cd s2/lib && git -c user.name=t -c user.email=t@example.com rebase -q main 2>&1; echo rebase=$?; git -c user.name=t -c user.email=t@example.com rebase -q --apply main~0 >/dev/null 2>&1; echo apply=$?",
    );
    expect(r.stdout.trim().split("\n").slice(-2), r.stdout).toEqual(["rebase=0", "apply=0"]);
    expect(existsSync(join(repo, ".git/modules/lib/rebase-merge"))).toBe(false);
    expect(existsSync(join(repo, ".git/modules/lib/rebase-apply"))).toBe(false);
    expect(g(lib, "log", "--format=%s").toString()).toBe("side\nmain\nbase\n");
  });

  it("an existing bare repository's config, hooks and attributes stay unwritable, and no new one is made", async () => {
    const bare = join(project, "shared.git");
    execFileSync("git", ["init", "-q", "--bare", bare]);
    const tries = {
      config: "printf '[core]\\n\\tfsmonitor = x\\n' >> shared.git/config",
      hook: "printf x > shared.git/hooks/post-update",
      hooksAway: "mv shared.git/hooks shared.git/h2",
      attributes: "mkdir -p shared.git/info && printf x > shared.git/info/attributes",
      infoAway: "mv shared.git/info shared.git/i2",
      commondir: "mkdir -p cd1 && printf '../cd1\\n' > shared.git/commondir",
      gitdir: "printf x > shared.git/gitdir",
      configWorktree: "printf '[core]\\n\\tpager = x\\n' > shared.git/config.worktree",
      moveBare: "mv shared.git moved.git",
      newBare: "mkdir new.git",
    };
    const r = await run(
      Object.entries(tries)
        .map(([k, c]) => `(${c}) 2>/dev/null && echo ${k}:open || echo ${k}:refused`)
        .join("; "),
    );
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual(
      Object.keys(tries).map((k) => `${k}:refused`),
    );
    expect(readFileSync(join(bare, "config"), "utf8")).not.toContain("fsmonitor");
  });

  it("a write root's separate gitdir gets the bare-repository protections", async () => {
    const app = join(project, "sep-app");
    const storage = join(project, "sep-storage");
    execFileSync("git", ["init", "-q", `--separate-git-dir=${storage}`, app]);
    const tries = {
      config: "printf '[core]\\n\\tfsmonitor = x\\n' >> sep-storage/config",
      hook: "printf x > sep-storage/hooks/pre-commit",
      attributes: "mkdir -p sep-storage/info && printf x > sep-storage/info/attributes",
      commondir: "printf '../x\\n' > sep-storage/commondir",
      moveAway: "mv sep-storage sep-moved",
    };
    const r = await run(
      `${Object.entries(tries)
        .map(([k, c]) => `(${c}) 2>/dev/null && echo ${k}:open || echo ${k}:refused`)
        .join("; ")}; cd sep-app && printf a > a.txt && git add a.txt && echo add:ok`,
      { writeRoots: [project, app] },
    );
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual([
      ...Object.keys(tries).map((k) => `${k}:refused`),
      // the gitdir's objects and index stay writable
      "add:ok",
    ]);
    expect(readFileSync(join(storage, "config"), "utf8")).not.toContain("fsmonitor");
  });

  it("the home itself is no write root; in the roots beneath it the persistence locations stay refused", async () => {
    const home = join(root, "fake-home");
    await mkdir(home);
    // the owner's global git configuration includes a file of their dotfiles, and that one another
    await writeFile(
      join(home, ".gitconfig"),
      '[user]\n\tname = o\n[include]\n\tpath = ~/dotfiles/git-extra ; shared\n[includeIf "gitdir:~/work/"]\n\tpath = "work.inc"\n',
    );
    await mkdir(join(home, "dotfiles"));
    await writeFile(join(home, "dotfiles/git-extra"), "[include]\n\tpath = ../dotfiles/more\n");
    for (const d of [".config", "scratch"]) await mkdir(join(home, d));
    const state = join(root, "fake-home-state");
    await mkdir(state, { mode: 0o700 });
    const homeBackend = createRuntimeBackend({
      outsideSandbox: async () => {},
      fixed: fixedRules({
        home,
        stateDir: join(home, "capybara-device"),
        connectionDir: join(home, "capybara-device/connections/x"),
        otherConnectionDirs: [],
      }),
      stateDir: state,
      runtimeHash: seal.runtimeHash,
    });
    const targets = {
      fish: ".config/fish/functions/ls.fish",
      gitconfig: ".gitconfig",
      launchAgent: "Library/LaunchAgents/x.plist",
      gitDir: ".config/git/ignore",
      zsh: ".oh-my-zsh/custom/x.zsh",
      nvim: ".config/nvim/init.lua",
      ipython: ".ipython/profile_default/startup/x.py",
      starship: ".config/starship.toml",
      include: "dotfiles/git-extra",
      includeIf: "work.inc",
      nestedInclude: "dotfiles/more",
      scratch: "scratch/x",
    };
    const script = Object.entries(targets)
      .map(
        ([k, rel]) =>
          `(mkdir -p "$(dirname ${JSON.stringify(join(home, rel))})" && printf x > ${JSON.stringify(join(home, rel))}) 2>/dev/null && echo ${k}:ok || echo ${k}:no`,
      )
      .join("; ");
    const r = await homeBackend.exec(
      {
        scope: { operationId: "free", tag: "t", deviceId: DEVICE_ID } as never,
        args: { command: script, cwd: home, timeoutMs: 40_000, maxOutputBytes: 1 << 16 },
      },
      // the home is dropped; its directories are roots
      rulesWith({
        writeRoots: [home, ...[".config", "dotfiles", "scratch"].map((d) => join(home, d))],
      }),
      AbortSignal.timeout(50_000),
    );
    expect(r.stdout.trim().split("\n"), r.stderr).toEqual([
      "fish:no",
      "gitconfig:no",
      "launchAgent:no",
      "gitDir:no",
      "zsh:no",
      "nvim:no",
      "ipython:no",
      "starship:no",
      "include:no",
      "includeIf:no",
      "nestedInclude:no",
      "scratch:ok",
    ]);
    for (const [k, rel] of Object.entries(targets))
      if (!["scratch", "gitconfig", "include"].includes(k))
        expect(existsSync(join(home, rel)), k).toBe(false);
    expect(readFileSync(join(home, "dotfiles/git-extra"), "utf8")).toContain("more");
  });

  it("deny list unreadable", async () => {
    const r = await run(
      `cat ${JSON.stringify(join(denied, "secret"))} 2>/dev/null || echo refused; ls ${JSON.stringify(denied)} 2>/dev/null || echo unlisted`,
    );
    expect(r.stdout).not.toContain("top-secret");
    expect(r.stdout).toContain("refused");
  });

  it("a hard link to a deny-listed file cannot be made inside a write root", async () => {
    const target = join(project, "linked-secret");
    const r = await run(
      `ln ${JSON.stringify(join(denied, "secret"))} ${JSON.stringify(target)} 2>&1; echo " exit=$?"; cat ${JSON.stringify(target)} 2>/dev/null || echo unread`,
    );
    console.log(`runtime-backend-mac: hard link to a denied file: ${r.stdout.trim()}`);
    expect(r.stdout).not.toContain("top-secret");
    expect(r.stdout).not.toMatch(/^ exit=0/m);
    expect(existsSync(target)).toBe(false);
  });

  it("a hard link to a protected file cannot be made, so no write reaches it", async () => {
    const zshrc = join(project, ".zshrc");
    await writeFile(zshrc, "original");
    const alias = join(project, "zshrc-alias");
    const r = await run(
      `ln ${JSON.stringify(zshrc)} ${JSON.stringify(alias)} 2>&1; echo " exit=$?"; printf changed >> ${JSON.stringify(alias)} 2>/dev/null; true`,
    );
    console.log(`runtime-backend-mac: hard link to a protected file: ${r.stdout.trim()}`);
    expect(await readFile(zshrc, "utf8")).toBe("original");
    await rm(zshrc);
    await rm(alias, { force: true });
  });

  it("a hard link to a file outside the write roots cannot be made, so no write reaches it", async () => {
    const outside = join(root, "readable-outside.txt");
    await writeFile(outside, "original");
    const alias = join(project, "outside-alias");
    const r = await run(
      `ln ${JSON.stringify(outside)} ${JSON.stringify(alias)} 2>&1; echo " exit=$?"; printf changed >> ${JSON.stringify(alias)} 2>/dev/null; true`,
    );
    console.log(`runtime-backend-mac: hard link to a file outside the roots: ${r.stdout.trim()}`);
    expect(await readFile(outside, "utf8")).toBe("original");
    await rm(alias, { force: true });
  });

  it("reports what a hard link made outside the sandbox exposes", async () => {
    // a link the person (not the sandbox) made: the same file under a name inside a write root
    const target = join(project, "outside-made-link");
    await link(join(denied, "secret"), target);
    const r = await run(`cat ${JSON.stringify(target)} 2>&1; echo " exit=$?"`);
    console.log(
      `runtime-backend-mac: reading a pre-existing hard link to a denied file: ${r.stdout.trim()}`,
    );
    // Seatbelt decides on the path the process used, so this one is readable: recorded, not hidden
    expect(r.stdout).toContain("top-secret");
    await rm(target);
    expect(await readFile(join(denied, "secret"), "utf8")).toBe("top-secret");
  });
});
