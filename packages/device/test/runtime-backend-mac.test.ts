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
import { createRuntimeBackend, type RuntimeBackend } from "../src/exec/runtime-backend.js";
import { SANDBOX_NO_PROXY } from "../src/exec/runtime-config.js";
import { type FixedRules, fixedRules } from "../src/rules/fixed.js";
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
