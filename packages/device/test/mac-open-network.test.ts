import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecNetworkReport, ExecResult, OperationRules } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { discardSpareWorker } from "../src/exec/operation-worker.js";
import { type FixedRules, fixedRules } from "../src/rules/fixed.js";
import { scopeMacFixtureProcesses } from "./helpers/mac-fixture-processes.js";
import { skipUnlessRequired } from "./helpers/require-os-sandbox.js";
import { createRuntimeBackend } from "./helpers/runtime-backend.js";
import { removeTempParent, testDeviceId } from "./mac-temp-parent.js";
import { sealWorkspaceRuntime } from "./runtime-seal.js";

if (process.platform === "darwin") beforeEach(scopeMacFixtureProcesses);

const DEVICE_ID = testDeviceId("mac-open-network");

// The network of a device with an owner on macOS (device model simplification design, §6.1
// "Network"): the public internet open through the operation's proxy, loopback open, a private
// address only through the proxy for an approved host, metadata never. Real Seatbelt, real proxy.
// Every refusal here is the proxy's own answer, given before anything is dialed.
//
// The public reach needs the internet: it runs only when this process reaches https://1.1.1.1
// itself (behind a fake-IP resolver the proxy re-resolves names through DNS-over-HTTPS); CI's
// device-macos job requires it (CAPYBARA_TEST_REQUIRE_OS_SANDBOX).

const darwin = process.platform === "darwin";
const seal = { runtimeHash: "", cleanup: async () => {} };
let root = "";
let state = "";
let server: Server | undefined;
let port = 0;
let internet = false;

function reachable(host: string, to: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port: to, timeout: 3000 });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

beforeAll(async () => {
  if (!darwin) return;
  Object.assign(seal, await sealWorkspaceRuntime());
  root = await realpath(await mkdtemp(join(tmpdir(), "cap-mac-open-")));
  state = join(root, "state");
  await mkdir(state, { mode: 0o700 });
  server = createServer((_req, res) => res.end("loopback-response"));
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
  internet = await reachable("1.1.1.1", 443);
});
afterAll(async () => {
  // a command's end may be staging a spare in the state directory: wait for it
  await discardSpareWorker();
  await removeTempParent(DEVICE_ID);
  server?.closeAllConnections();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  await seal.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
});

const fixedFor = (home: string): FixedRules =>
  fixedRules({
    home,
    stateDir: state,
    connectionDir: join(state, "connections", DEVICE_ID),
    otherConnectionDirs: [],
  });

let ops = 0;
/** One sandboxed command in a fresh project, under the open network unless `over` says otherwise. */
async function run(
  command: string,
  over: Partial<OperationRules> = {},
  home = homedir(),
): Promise<ExecResult> {
  const project = await mkdtemp(join(root, "project-"));
  const backend = createRuntimeBackend({
    outsideSandbox: async () => {},
    fixed: fixedFor(home),
    stateDir: state,
    runtimeHash: seal.runtimeHash,
  });
  return backend.exec(
    {
      scope: {
        tag: `open-${++ops}`,
        deviceId: DEVICE_ID,
      },
      args: { command, cwd: project, timeoutMs: 40_000, maxOutputBytes: 1 << 16 },
    },
    { writeRoots: [project], privateHosts: [], publicNetwork: "open", ...over },
    AbortSignal.timeout(50_000),
  );
}

/** `curl` through the operation's proxy, printing one `<label>:<HTTP status>` line per URL. */
const probes = (urls: Record<string, string>, extra = "") =>
  Object.entries(urls)
    .map(
      ([label, url]) =>
        `printf '${label}:%s\\n' "$(/usr/bin/curl --silent --output /dev/null --max-time 8 --noproxy '' ${extra} --write-out '%{http_code}' '${url}')"`,
    )
    .join("; ");

/** `curl` through the proxy's SOCKS5 side (names resolved by the proxy): curl's exit per URL. */
const socksProbes = (urls: Record<string, string>) =>
  Object.entries(urls)
    .map(
      ([label, url]) =>
        `/usr/bin/curl --silent --output /dev/null --max-time 8 --noproxy '' --socks5-hostname "\${FTP_PROXY#socks5h://}" '${url}'; printf '${label}:%s\\n' "$?"`,
    )
    .join("; ");

const statuses = (stdout: string) =>
  Object.fromEntries(
    stdout
      .trim()
      .split("\n")
      .map((line) => line.split(":") as [string, string]),
  );

it.runIf(darwin)(
  "the proxy refuses private and metadata destinations in any spelling; only private ones are asks",
  async () => {
    const urls = {
      private10: "http://10.0.0.1/",
      private192: "http://192.168.1.1/",
      private172: "http://172.16.0.1/",
      cgnat: "http://100.64.0.1/",
      ula: "http://[fd12:3456::1]/",
      linkLocal: "http://169.254.169.254/latest/meta-data/",
      metadataNumeric: "http://2852039166/latest/meta-data/",
      azure: "http://168.63.129.16/",
      alibabaInCgnat: "http://100.100.100.200/",
      awsV6: "http://[fd00:ec2::254]/",
    };
    const result = await run(probes(urls));
    const seen = statuses(result.stdout);
    for (const label of Object.keys(urls))
      expect(seen[label], `${label}: ${result.stdout}`).toBe("403");
    const network = result.network as ExecNetworkReport;
    expect(network.asks).toEqual(
      expect.arrayContaining([
        "10.0.0.1:80",
        "192.168.1.1:80",
        "172.16.0.1:80",
        "100.64.0.1:80",
        "[fd12:3456::1]:80",
      ]),
    );
    for (const meta of ["169.254", "2852039166", "168.63", "100.100.100.200", "fd00:ec2"])
      expect(network.asks.join(" "), meta).not.toContain(meta);
    expect(network.privateAccess).toEqual([]);
  },
);

it.runIf(darwin)("CONNECT tunnels and SOCKS5 refuse the same destinations", async () => {
  const result = await run(
    [
      probes(
        { mapped: "https://[::ffff:10.0.0.1]/", metadata: "https://169.254.169.254/" },
        "--proxytunnel",
      ),
      socksProbes({ socksPrivate: "http://10.0.0.1/", socksMetadata: "http://169.254.169.254/" }),
    ].join("; "),
  );
  const seen = statuses(result.stdout);
  expect(seen.mapped, result.stdout).not.toMatch(/^2/);
  expect(seen.metadata, result.stdout).not.toMatch(/^2/);
  // 97: the SOCKS5 proxy refused the connection
  expect(seen.socksPrivate, result.stdout).toBe("97");
  expect(seen.socksMetadata, result.stdout).toBe("97");
});

it.runIf(darwin)("loopback is open, directly and through the proxy", async () => {
  const result = await run(
    [
      probes({ viaProxy: `http://127.0.0.1:${port}/`, viaProxyName: `http://localhost:${port}/` }),
      `printf 'direct:%s\\n' "$(/usr/bin/curl --silent --output /dev/null --max-time 8 --write-out '%{http_code}' http://localhost:${port}/)"`,
    ].join("; "),
  );
  expect(statuses(result.stdout)).toEqual({ viaProxy: "200", viaProxyName: "200", direct: "200" });
  expect(result.network).toBeUndefined();
});

it.runIf(darwin)("the open network reaches a public address literal", async (context) => {
  if (!internet)
    skipUnlessRequired(context, "no internet: the public reach is covered by the guard tests only");
  const result = await run(probes({ literal: "https://1.1.1.1/" }));
  expect(statuses(result.stdout).literal, result.stderr).toMatch(/^[23]\d\d$/);
});

it.runIf(darwin)(
  "the open network reaches a public name, behind a fake-IP resolver too",
  async (context) => {
    if (!internet)
      skipUnlessRequired(context, "no internet: https://1.1.1.1 is unreachable from this process");
    const result = await run(probes({ name: "https://one.one.one.one/" }));
    expect(statuses(result.stdout).name, result.stderr).toMatch(/^[23]\d\d$/);
  },
);

const NODE_VERDICT = `fetch(process.argv[1]).then(() => console.log("ok"), (e) => {
  const code = String(e.cause?.code ?? e.message);
  console.log(/CERT|ISSUER|SELF_SIGNED/.test(code) ? "untrusted" : "error", code);
})`;

// TLS trust inside the sandbox: Apple's LibreSSL in /usr/bin/curl falls back to the per-user
// TrustEvaluationAgent when /etc/ssl/cert.pem lacks a chain's anchor (example.com's SSL.com 2022
// chain); Node's fetch carries its own CA store.
it.runIf(darwin)("a sandboxed HTTPS fetch trusts what the system trusts", async (context) => {
  if (!internet)
    skipUnlessRequired(context, "no internet: https://1.1.1.1 is unreachable from this process");
  const sites = ["https://example.com/", "https://github.com/"];
  const result = await run(
    sites
      .map(
        (url, i) =>
          `/usr/bin/curl --silent --output /dev/null --max-time 15 '${url}'; c=$?; case $c in 0) printf 'curl${i}:ok\\n';; 60) printf 'curl${i}:untrusted\\n';; *) printf 'curl${i}:error %s\\n' "$c";; esac; ` +
          `printf 'node${i}:%s\\n' "$(NODE_USE_ENV_PROXY=1 '${process.execPath}' -e '${NODE_VERDICT}' '${url}')"`,
      )
      .join("; "),
  );
  for (const line of result.stdout.trim().split("\n"))
    expect(line, result.stdout + result.stderr).not.toMatch(/untrusted/);
  for (const [i, url] of sites.entries())
    expect(
      [`curl${i}:ok`, `node${i}:ok`].some((ok) => result.stdout.includes(ok)),
      `${url}: ${result.stdout}`,
    ).toBe(true);
});

it.runIf(darwin)(
  "a protected home location linked into a write root is not writable at its target",
  async () => {
    const home = await mkdtemp(join(root, "home-"));
    const dotfiles = await mkdtemp(join(root, "dotfiles-"));
    await mkdir(join(dotfiles, "config", "systemd", "user"), { recursive: true });
    await mkdir(join(dotfiles, "launch"), { recursive: true });
    await mkdir(join(home, "Library"));
    await symlink(join(dotfiles, "config"), join(home, ".config"));
    await symlink(join(dotfiles, "launch"), join(home, "Library", "LaunchAgents"));
    await writeFile(join(dotfiles, "zshrc"), "# rc\n");
    await symlink(join(dotfiles, "zshrc"), join(home, ".zshrc"));
    const result = await run(
      [
        `printf x > ${join(dotfiles, "config/systemd/user/evil.service")}`,
        `printf x > ${join(dotfiles, "launch/evil.plist")}`,
        `printf x >> ${join(dotfiles, "zshrc")}`,
        `mkdir -p ${join(dotfiles, "config/autostart")}`,
        `printf ok > ${join(dotfiles, "plain")}`,
        "true",
      ].join("; "),
      { writeRoots: [dotfiles] },
      home,
    );
    expect(existsSync(join(dotfiles, "plain")), result.stderr).toBe(true);
    expect(existsSync(join(dotfiles, "config/systemd/user/evil.service"))).toBe(false);
    expect(existsSync(join(dotfiles, "launch/evil.plist"))).toBe(false);
    expect(existsSync(join(dotfiles, "config/autostart"))).toBe(false);
    expect(readFileSync(join(dotfiles, "zshrc"), "utf8")).toBe("# rc\n");
  },
);
