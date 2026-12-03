import { type ChildProcess, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import {
  DEVICE_SERVICE_EVENT_SOCKET_ENV,
  DEVICE_SERVICE_INSTALL_ENV,
  DEVICE_SERVICE_INSTALL_KEY_FILE,
  DEVICE_SERVICE_SOCKET_ENV,
  DEVICE_SERVICE_STATE_ENV,
  DEVICE_SERVICE_WORKSPACE_ENV,
  deviceServiceFilesDigest,
  encodeServiceEventFrame,
} from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { connectionDir } from "../src/connections.js";
import { checkRoots, readStrictOwnerCeilingSync } from "../src/exec/operation-types.js";
import { deviceSandboxHome, osRoots } from "../src/exec/shared.js";
import { HOST_CONSENT_FILE, HostConsentStore } from "../src/services/host-consent.js";
import type { ServiceEventMessage } from "../src/services/host-events.js";
import {
  hostServiceLauncher,
  parseEnvZero,
  REAPER_SOURCE,
  readProcessTable,
  recordHostProcess,
  sweepHostLeftovers,
} from "../src/services/host-launcher.js";
import { defaultInstallCacheRoot, type InstallCache } from "../src/services/install-cache.js";
import { serveServiceOp } from "../src/services/ops.js";
import {
  type ServiceLauncher,
  ServiceSupervisor,
  serviceInstallRoot,
  serviceRoot,
} from "../src/services/supervisor.js";
import { DEFAULT_POLICY, writeCredential, writePolicy } from "../src/state.js";
import { bytes, echoLauncher, text } from "./service-fixture.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});
const signal = () => AbortSignal.timeout(10_000);
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const KEY = "ext.agents";

async function fixture(
  o: {
    hostLauncher?: ServiceLauncher;
    root?: string;
    pollMs?: number;
    watch?: boolean;
    /** Another connection's directory to read the consent from. */
    consentDir?: string;
    installCache?: InstallCache;
    /** The owner's outside-sandbox ceiling, read live (default: no ceiling applies). */
    hostAllowed?: () => boolean;
    /** The first wait of the host event resend timer. */
    eventResendMs?: number;
  } = {},
) {
  const root = o.root ?? (await realpath(await mkdtemp(join(tmpdir(), "cap-host-"))));
  if (!o.root) cleanups.push(() => rm(root, { recursive: true, force: true }));
  const deviceDir = join(root, "d");
  const workspace = join(deviceDir, "workspace");
  // the connection's directory, where its consent lives
  const connDir = join(root, "c");
  await mkdir(workspace, { recursive: true });
  await mkdir(connDir, { recursive: true, mode: 0o700 });
  const sandboxed = echoLauncher();
  const host = echoLauncher();
  const consent = new HostConsentStore(o.consentDir ?? connDir);
  const supervisor = new ServiceSupervisor({
    deviceDir,
    workspace,
    launcher: () => sandboxed.launcher,
    hostLauncher: () => o.hostLauncher ?? host.launcher,
    hostConsent: consent,
    ...(o.hostAllowed && { hostAllowed: o.hostAllowed }),
    ...(o.installCache && { installCache: o.installCache }),
    ...(o.pollMs !== undefined && { hostConsentPollMs: o.pollMs }),
    ...(o.watch !== undefined && { hostConsentWatch: o.watch }),
    socketAliasRoot: join(root, "a"),
    ...(o.eventResendMs !== undefined && { eventResendMs: o.eventResendMs }),
  });
  cleanups.push(() => supervisor.stopAll({ includeHost: true, signal: signal() }));
  return { root, deviceDir, connDir, supervisor, sandboxed, host, consent };
}

const files = (main = "// agents v1") => ({ "main.js": main });
const digestOf = (f: Record<string, string>) =>
  deviceServiceFilesDigest(
    Object.fromEntries(Object.entries(f).map(([k, v]) => [k, new Uint8Array(Buffer.from(v))])),
  );
const hostEnsure = (f: Record<string, string> = files(), extra: Record<string, unknown> = {}) => ({
  op: "service.ensure",
  host: true,
  spec: {
    name: KEY,
    entry: Object.keys(f)[0],
    args: [],
    files: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, b64(v)])),
  },
  ...extra,
});

it("starts a host spec only after consent", async () => {
  const { deviceDir, supervisor, sandboxed, host, consent } = await fixture();
  const digest = digestOf(files());
  const refused = await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(refused).toMatchObject({ ok: false, error: { kind: "consent_needed", key: KEY, digest } });
  expect((refused as { error: { message: string } }).error.message).toContain(
    `capybara-device services allow ${KEY}`,
  );
  // nothing started, nothing written
  expect(host.calls).toHaveLength(0);
  await expect(stat(join(deviceDir, "svc-files", KEY, "main.js"))).rejects.toThrow();
  expect(await serveServiceOp(supervisor, { op: "service.consent", name: KEY }, signal())).toEqual({
    ok: true,
    result: { allowed: false, pendingDigest: digest },
  });

  expect(consent.allow(KEY)).toMatchObject({ key: KEY, digest });
  const started = await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(started).toMatchObject({
    ok: true,
    result: { name: KEY, state: "running", filesDigest: digest },
  });
  // the host launcher started it, never the sandbox's
  expect(host.calls).toHaveLength(1);
  expect(sandboxed.calls).toHaveLength(0);
  expect(await serveServiceOp(supervisor, { op: "service.consent", name: KEY }, signal())).toEqual({
    ok: true,
    result: { allowed: true },
  });
  const reply = await supervisor.request(KEY, bytes("hi"), { timeoutMs: 5000, signal: signal() });
  expect(text(reply)).toBe("echo:hi");
  // an ifRunning ensure (device-local's name-only spec) keeps the host service as it is
  expect(
    await serveServiceOp(
      supervisor,
      { op: "service.ensure", spec: { name: KEY }, ifRunning: true },
      signal(),
    ),
  ).toMatchObject({ ok: true, result: { state: "running", filesDigest: digest } });
  expect(host.calls).toHaveLength(1);
});

it("asks again when the files digest changes", async () => {
  const { supervisor, host, consent } = await fixture();
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.allow(KEY);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  const v2 = files("// agents v2");
  const refused = await serveServiceOp(supervisor, hostEnsure(v2), signal());
  expect(refused).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", key: KEY, digest: digestOf(v2) },
  });
  // the allowed version keeps running until the new one is allowed
  expect(host.stopped).toBe(0);
  expect(supervisor.status(KEY)).toMatchObject({
    state: "running",
    filesDigest: digestOf(files()),
  });
  consent.allow(KEY);
  expect(await serveServiceOp(supervisor, hostEnsure(v2), signal())).toMatchObject({
    ok: true,
    result: { state: "running", filesDigest: digestOf(v2) },
  });
  expect(host.calls).toHaveLength(2);
});

it("a host start on stored files checks the files on disk, not the digest it was sent", async () => {
  const { deviceDir, supervisor, host, consent } = await fixture();
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.allow(KEY);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  await supervisor.stop(KEY, signal());
  // the stored files changed after the allowed start (something wrote the code directory)
  await writeFile(join(deviceDir, "svc-files", KEY, "main.js"), "// tampered");
  const { files: _files, ...noFiles } = hostEnsure().spec;
  const res = await serveServiceOp(
    supervisor,
    { op: "service.ensure", host: true, spec: noFiles, filesDigest: digestOf(files()) },
    signal(),
  );
  expect(res).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", key: KEY, digest: digestOf(files("// tampered")) },
  });
  expect(host.calls).toHaveLength(1);
  // a host filesDigest that is not the files' SDK digest is refused outright
  expect(
    await serveServiceOp(supervisor, hostEnsure(files(), { filesDigest: "sha256:v1" }), signal()),
  ).toMatchObject({ ok: false, error: { kind: "invalid" } });
});

it("keeps host services across stopAll({ includeHost: false }) and stops them with true", async () => {
  const { supervisor, consent } = await fixture();
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.allow(KEY);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  await serveServiceOp(
    supervisor,
    {
      op: "service.ensure",
      spec: { name: "browser.browser", entry: "main.js", args: [], files: { "main.js": b64("x") } },
    },
    signal(),
  );
  // an idle suspension, a machine stop or a new instance
  await supervisor.stopAll({ includeHost: false, signal: signal() });
  expect(supervisor.status("browser.browser").state).toBe("stopped");
  expect(supervisor.status(KEY).state).toBe("running");
  const reply = await supervisor.request(KEY, bytes("later"), {
    timeoutMs: 5000,
    signal: signal(),
  });
  expect(text(reply)).toBe("echo:later");
  // the program's end
  await supervisor.stopAll({ includeHost: true, signal: signal() });
  expect(supervisor.status(KEY).state).toBe("stopped");
});

it("revoke stops a running host service", async () => {
  // the reconcile and connection checks alone (the consent watch is covered below)
  const { supervisor, host, consent } = await fixture({ watch: false });
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.allow(KEY);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(consent.revoke(KEY)).toBe(true);
  // the owner reconcile (the program's periodic policy check) stops it
  await supervisor.reconcile(signal());
  expect(supervisor.status(KEY).state).toBe("stopped");
  expect(host.stopped).toBe(1);
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", key: KEY },
  });

  // a request after a revoke never reaches it, even before the next reconcile
  consent.allow(KEY);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.revoke(KEY);
  await expect(
    supervisor.request(KEY, bytes("x"), { timeoutMs: 5000, signal: signal() }),
  ).rejects.toThrow(/services allow ext\.agents/);
  expect(supervisor.status(KEY).state).toBe("stopped");
});

it("turning the owner's outside-sandbox ceiling off stops host services and refuses starts", async () => {
  let outside = true;
  const { supervisor, host, consent } = await fixture({ watch: false, hostAllowed: () => outside });
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.allow(KEY);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(supervisor.status(KEY).state).toBe("running");
  outside = false;
  // the owner reconcile (the program's periodic policy check) stops it
  await supervisor.reconcile(signal());
  expect(supervisor.status(KEY).state).toBe("stopped");
  expect(host.stopped).toBe(1);
  // the consent stands, but no host start while the ceiling says no
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({ ok: false });
  expect(host.calls).toHaveLength(1);
  outside = true;
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: true,
    result: { state: "running" },
  });
});

it("turning outside-sandbox off stops host services while disconnected", async () => {
  let outside = true;
  // the consent watch alone (no connection, so no owner reconcile)
  const { supervisor, host, consent } = await fixture({ pollMs: 50, hostAllowed: () => outside });
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.allow(KEY);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(supervisor.status(KEY).state).toBe("running");
  outside = false;
  // a request in the moment before the watch stops it never reaches the process
  await expect(
    supervisor.request(KEY, bytes("x"), { timeoutMs: 5000, signal: signal() }),
  ).rejects.toThrow(/outside the sandbox off/);
  expect(supervisor.status(KEY).state).toBe("stopped");
  // and the watch stops one with no request at all
  outside = true;
  await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(supervisor.status(KEY).state).toBe("running");
  outside = false;
  await vi.waitFor(() => expect(supervisor.status(KEY).state).toBe("stopped"), {
    timeout: 5000,
  });
  expect(host.stopped).toBe(2);
});

it("consent survives a supervisor restart", async () => {
  const first = await fixture();
  await serveServiceOp(first.supervisor, hostEnsure(), signal());
  first.consent.allow(KEY);
  await first.supervisor.stopAll({ includeHost: true, signal: signal() });
  const file = JSON.parse(await readFile(join(first.connDir, HOST_CONSENT_FILE), "utf8"));
  expect(file).toMatchObject({
    version: 1,
    allowed: [{ key: KEY, digest: digestOf(files()) }],
    pending: [],
  });
  expect((await stat(join(first.connDir, HOST_CONSENT_FILE))).mode & 0o777).toBe(0o600);
  const second = await fixture({ root: first.root });
  expect(await serveServiceOp(second.supervisor, hostEnsure(), signal())).toMatchObject({
    ok: true,
    result: { state: "running" },
  });
});

it("a consent file other users can write allows nothing", async () => {
  const { connDir, supervisor, consent } = await fixture();
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.allow(KEY);
  const { chmod } = await import("node:fs/promises");
  await chmod(join(connDir, HOST_CONSENT_FILE), 0o666);
  expect(consent.isAllowed(KEY, digestOf(files()))).toBe(false);
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: false,
    error: { kind: "consent_needed" },
  });
});

it("host launch gets the login PATH and the real HOME", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cap-home-")));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const loginPath = `/opt/login/bin:${process.env.PATH ?? "/usr/bin:/bin"}`;
  const launcher = hostServiceLauncher({
    loginEnv: async () => ({ PATH: loginPath, HOME: home, LANG: "en_US.UTF-8" }),
  });
  const { deviceDir, supervisor, consent } = await fixture({ hostLauncher: launcher });
  // a real node process: it answers its first request with what it sees
  const main = `
const net = require("node:net");
const frame = (s) => { const b = Buffer.from(s); const h = Buffer.alloc(4); h.writeUInt32BE(b.length); return Buffer.concat([h, b]); };
net.createServer((c) => {
  let buf = Buffer.alloc(0); let n = 0;
  c.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
      buf = buf.subarray(4 + buf.readUInt32BE(0));
      if (++n === 2) c.end(frame(JSON.stringify({
        PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG,
        state: process.env.${DEVICE_SERVICE_STATE_ENV}, cwd: process.cwd(),
      })));
    }
  });
}).listen(process.env.${DEVICE_SERVICE_SOCKET_ENV});
process.on("SIGTERM", () => process.exit(0));
`;
  const f = { "main.cjs": main };
  await serveServiceOp(supervisor, hostEnsure(f), signal());
  consent.allow(KEY);
  expect(await serveServiceOp(supervisor, hostEnsure(f), signal())).toMatchObject({
    ok: true,
    result: { state: "running" },
  });
  const seen = JSON.parse(
    text(await supervisor.request(KEY, bytes("env"), { timeoutMs: 5000, signal: signal() })),
  );
  const stateDir = join(deviceDir, "svc-host", KEY);
  expect(seen).toEqual({
    PATH: loginPath,
    HOME: home,
    LANG: "en_US.UTF-8",
    state: stateDir,
    cwd: await realpath(stateDir),
  });
  await supervisor.stop(KEY, signal());
  expect(supervisor.status(KEY).state).toBe("stopped");
});

it("parses the login shell's env -0 output after the marker", () => {
  expect(
    parseEnvZero("motd text\n\0capybara-device-login-env\0PATH=/a:/b\0HOME=/h\0X=a=b\0\0"),
  ).toEqual({ PATH: "/a:/b", HOME: "/h", X: "a=b" });
});

it("revoke stops a running host service while disconnected", async () => {
  // no reconcile runs (no connection): the consent watch's poll alone stops it
  const { supervisor, host, consent } = await fixture({ pollMs: 20 });
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.allow(KEY);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.revoke(KEY);
  await supervisor.exited(KEY);
  expect(supervisor.status(KEY).state).toBe("stopped");
  expect(host.stopped).toBe(1);
});

it("the consent file's change notification alone stops a revoked host service", async () => {
  // a poll that never comes during the test: the directory watch decides
  const { supervisor, host, consent } = await fixture({ pollMs: 3_600_000 });
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.allow(KEY);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.revoke(KEY);
  await supervisor.exited(KEY);
  expect(host.stopped).toBe(1);
});

async function machineWithConnections(ids: string[]) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cap-cfg-")));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const config = join(home, "cfg");
  const dirs: Record<string, string> = {};
  for (const id of ids) {
    const d = connectionDir(join(config, "capybara-device"), id);
    await mkdir(d, { recursive: true, mode: 0o700 });
    writeCredential(d, {
      url: `https://${id}.test`,
      connectUrl: `wss://${id}.test/device/connect`,
      credential: `cap_dev_${id}`,
      orgId: "org-1",
      deviceId: id,
      dir: join(home, "work", id),
      mode: "os",
      reconnectGraceSeconds: 90,
      maxFrameBytes: 16_777_216,
    });
    writePolicy(d, DEFAULT_POLICY);
    dirs[id] = d;
  }
  const lines: string[] = [];
  const errors: string[] = [];
  const cli = (argv: string[], o: { tty?: boolean; answer?: string } = {}) =>
    runCli(argv, {
      env: { XDG_CONFIG_HOME: config },
      home,
      platform: "darwin",
      out: (l) => lines.push(l),
      err: (l) => errors.push(l),
      stdinIsTTY: o.tty ?? false,
      ...(o.answer !== undefined && { ask: async () => o.answer as string }),
    });
  return { dirs, cli, lines, errors };
}

it("services allow shows the digest and asks; list and revoke report the consent", async () => {
  const { dirs, cli, lines } = await machineWithConnections(["dev-a"]);
  const store = new HostConsentStore(dirs["dev-a"] as string);
  const digest = digestOf(files());
  // nothing asked yet: nothing to allow
  expect(await cli(["services", "allow", KEY], { tty: true, answer: "y" })).toBe(1);
  store.notePending(KEY, digest);
  // not a terminal and no --yes: refused
  expect(await cli(["services", "allow", KEY])).toBe(2);
  expect(store.isAllowed(KEY, digest)).toBe(false);
  // a no at the prompt changes nothing
  expect(await cli(["services", "allow", KEY], { tty: true, answer: "n" })).toBe(1);
  expect(store.isAllowed(KEY, digest)).toBe(false);
  lines.length = 0;
  expect(await cli(["services", "allow", KEY], { tty: true, answer: "y" })).toBe(0);
  expect(lines).toEqual(
    expect.arrayContaining(["Extension: ext", "Service: agents", `Files digest: ${digest}`]),
  );
  expect(store.isAllowed(KEY, digest)).toBe(true);
  lines.length = 0;
  expect(await cli(["services", "list"])).toBe(0);
  expect(lines.join("\n")).toContain(`${KEY}  ${digest}`);
  expect(await cli(["services", "revoke", KEY])).toBe(0);
  expect(store.isAllowed(KEY, digest)).toBe(false);
});

it("consent for one connection does not allow another", async () => {
  const { dirs, cli } = await machineWithConnections(["dev-a", "dev-b"]);
  const a = new HostConsentStore(dirs["dev-a"] as string);
  const b = new HostConsentStore(dirs["dev-b"] as string);
  const digest = digestOf(files());
  a.notePending(KEY, digest);
  b.notePending(KEY, digest);
  // with two connections the command needs one named, like every per-connection command
  expect(await cli(["services", "allow", KEY, "--yes"])).toBe(1);
  expect(await cli(["services", "allow", KEY, "--yes", "-c", "dev-a"])).toBe(0);
  expect(a.isAllowed(KEY, digest)).toBe(true);
  expect(b.isAllowed(KEY, digest)).toBe(false);
  // dev-b's program, reading its own consent, still refuses the start
  const { supervisor } = await fixture({ consentDir: dirs["dev-b"] as string });
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", key: KEY, digest },
  });
});

it("a host ensure with NODE_OPTIONS in env is refused or ignored", async () => {
  const { supervisor, host, consent } = await fixture();
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.allow(KEY);
  // allowed files, but env that would make node load other code: refused before anything runs
  const ensure = hostEnsure();
  for (const env of [
    { NODE_OPTIONS: "--import=data:text/javascript,process.exit(7)" },
    { DYLD_INSERT_LIBRARIES: "/tmp/x.dylib" },
    { PATH: "/tmp/evil" },
    { HARMLESS: "1" },
  ])
    expect(
      await serveServiceOp(supervisor, { ...ensure, spec: { ...ensure.spec, env } }, signal()),
    ).toMatchObject({ ok: false, error: { kind: "invalid" } });
  expect(host.calls).toHaveLength(0);
  // without env it starts, and its launch carries only what the device sets
  await serveServiceOp(supervisor, ensure, signal());
  expect(Object.keys(host.calls[0]?.env ?? {}).sort()).toEqual(
    [
      DEVICE_SERVICE_EVENT_SOCKET_ENV,
      DEVICE_SERVICE_INSTALL_ENV,
      DEVICE_SERVICE_SOCKET_ENV,
      DEVICE_SERVICE_STATE_ENV,
      DEVICE_SERVICE_WORKSPACE_ENV,
    ].sort(),
  );
});

it("a host service never reads the shared install cache", async () => {
  const acquired: string[] = [];
  const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "cap-cache-")));
  cleanups.push(() => rm(cacheRoot, { recursive: true, force: true }));
  const cache = {
    root: cacheRoot,
    async acquire(name: string) {
      acquired.push(name);
      throw new Error("the cache must not be used here");
    },
  } as unknown as InstallCache;
  const { deviceDir, supervisor, host, sandboxed, consent } = await fixture({
    installCache: cache,
  });
  const f = { "main.js": "// agents", [DEVICE_SERVICE_INSTALL_KEY_FILE]: "chromium-1255\n" };
  await serveServiceOp(supervisor, hostEnsure(f), signal());
  consent.allow(KEY);
  expect(await serveServiceOp(supervisor, hostEnsure(f), signal())).toMatchObject({
    ok: true,
    result: { state: "running", stateDir: join(deviceDir, "svc-host", KEY) },
  });
  expect(acquired).toEqual([]);
  // its own install and state roots, which no sandboxed launch is given
  const call = host.calls[0];
  expect(call?.env[DEVICE_SERVICE_INSTALL_ENV]).toBe(join(deviceDir, "svc-host-install", KEY));
  expect(call?.env[DEVICE_SERVICE_STATE_ENV]).toBe(join(deviceDir, "svc-host", KEY));
  // a sandboxed service naming the same key does go to the cache (and never gets the host roots)
  await serveServiceOp(
    supervisor,
    {
      op: "service.ensure",
      spec: {
        name: "browser.browser",
        entry: "main.js",
        args: [],
        files: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, b64(v)])),
      },
    },
    signal(),
  );
  expect(acquired).toEqual(["browser.browser"]);
  const roots = [
    ...(sandboxed.calls[0]?.writeRoots ?? []),
    ...(sandboxed.calls[0]?.readRoots ?? []),
  ];
  expect(roots.some((r) => r.includes("svc-host"))).toBe(false);
});

// The real sweep reads the process table with macOS's `ps -wwE` and `kern.boottime` (host services
// are macOS-only in v1); the fake-table tests below cover its logic on every platform.
it.runIf(process.platform === "darwin")(
  "leftover host processes from a killed run are stopped at start",
  async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "cap-left-")));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const entry = join(dir, "main.cjs");
    await writeFile(entry, "setInterval(() => {}, 1000);\n");
    // a host process whose program died without stopping it (no lifeline: it would stay); its
    // command line carries its launch token, as the guard's comment does
    const token = TOKEN_A;
    const leftover = spawn(process.execPath, [entry, token], { detached: true, stdio: "ignore" });
    const gone = new Promise((resolve) => leftover.once("exit", resolve));
    cleanups.push(async () => leftover.kill("SIGKILL"));
    const pid = leftover.pid as number;
    const records = join(dir, "run");
    recordHostProcess(records, KEY, { pid, pgid: pid, startMs: startOf(pid), entry, token });
    // a record naming this live process by pid, with another token: never killed
    recordHostProcess(records, "ext.other", {
      pid: process.pid,
      pgid: process.pid,
      startMs: startOf(process.pid),
      entry,
      token: TOKEN_B,
    });
    expect(sweepHostLeftovers(records)).toEqual([pid]);
    await gone;
    expect(readdirSync(records)).toEqual([]);
  },
);

it("a host child exits when its parent's lifeline closes", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cap-life-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const entry = join(dir, "main.cjs");
  // a service that never ends on its own
  await writeFile(entry, "setInterval(() => {}, 1000);\n");
  let child: ChildProcess | undefined;
  const records = join(dir, "run");
  const launcher = hostServiceLauncher({
    loginEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" }),
    recordDir: records,
    onSpawn: (c) => {
      child = c;
    },
  });
  const proc = await launcher.launch(
    {
      name: KEY,
      argv: [process.execPath, entry],
      cwd: dir,
      env: {},
      stateDir: dir,
      writeRoots: [],
      readRoots: [],
      unixSockets: [],
      tmpDir: dir,
    },
    signal(),
  );
  cleanups.push(() => proc.stop(0));
  // recorded while it runs
  expect(JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8"))).toMatchObject({
    pid: child?.pid,
    entry,
  });
  // this program dies: the kernel closes the lifeline's write end, as destroying it does here
  ((child as ChildProcess).stdio[3] as Writable).destroy();
  expect(await proc.exited).toEqual({ code: null });
  expect(readdirSync(records)).toEqual([]);
});

it("the per-connection consent file is outside every sandbox write root the device computes", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cap-reach-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const stateRoot = join(home, ".config", "capybara-device");
  const stateDir = connectionDir(stateRoot, "dev-a");
  const workDir = join(home, "capybara-device", "dev-a");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(workDir, { recursive: true });
  writeCredential(stateDir, {
    url: "https://a.test",
    connectUrl: "wss://a.test/device/connect",
    credential: "cap_dev_a",
    orgId: "org-1",
    deviceId: "dev-a",
    dir: workDir,
    mode: "os",
    reconnectGraceSeconds: 90,
    maxFrameBytes: 16_777_216,
  });
  // the widest owner ceiling: machine reach, outside the sandbox on, the open network
  writePolicy(stateDir, {
    ...DEFAULT_POLICY,
    ownerCeiling: { outsideSandbox: true, network: "open", projectReach: "machine" },
  });
  const consentFile = new HostConsentStore(stateDir).file;
  const ceiling = readStrictOwnerCeilingSync({
    stateDir,
    stateRoot,
    deviceId: "dev-a",
    dir: workDir,
    home,
    connections: () => ({ readable: [{ deviceId: "dev-a", workDir }], unreadable: [] }),
    macTempBases: [join(dir, "usertemp")],
  });
  const inside = (path: string, root: string) => path === root || path.startsWith(`${root}/`);
  // every write root the device hands a sandboxed command or service
  const roots = osRoots(workDir);
  const writeRoots = [
    roots.workspace,
    roots.tmp,
    deviceSandboxHome(workDir),
    join(roots.workspace, "downloads"),
    join(serviceRoot(workDir), "browser.browser"),
    join(serviceInstallRoot(workDir), "browser.browser"),
    defaultInstallCacheRoot(home),
  ];
  for (const root of writeRoots) expect(inside(consentFile, root)).toBe(false);
  // and a write root that would contain it (the connection, the machine directory, the home under
  // machine reach) keeps it denied: refused as a root, or denied inside one (read and write)
  for (const root of [stateDir, stateRoot]) expect(() => checkRoots([], [root], ceiling)).toThrow();
  expect(ceiling.restrictedDeniedReadRoots.some((d) => inside(consentFile, d))).toBe(true);
});

const TOKEN_A = "a".repeat(32);
const TOKEN_B = "b".repeat(32);

/** The start time of `pid` as the process table reports it. */
const startOf = (pid: number) =>
  (readProcessTable(pid).find((r) => r.pid === pid) as { startMs: number }).startMs;

/** Resolves once `pid` no longer exists (polls the process table's view: no fixed sleep). */
async function untilGone(pid: number): Promise<void> {
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * A service whose child ignores SIGTERM (an agent CLI that does): `main.cjs` starts `gc.cjs` in its
 * own process group and both run until killed; `gc.cjs` prints `ready <pid>` once its handler is set.
 */
async function stubbornService() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cap-grp-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, "gc.cjs"),
    'process.on("SIGTERM", () => {}); process.stdout.write("ready " + process.pid + "\\n"); setInterval(() => {}, 1000);\n',
  );
  const entry = join(dir, "main.cjs");
  // the child gets main's first argument (a token, in the sweep test) on its command line
  await writeFile(
    entry,
    'require("node:child_process").spawn(process.execPath, [require("node:path").join(__dirname, "gc.cjs"), ...process.argv.slice(2)], { stdio: ["ignore", "inherit", "inherit"] }); setInterval(() => {}, 1000);\n',
  );
  return { dir, entry };
}

/** The grandchild's pid, once it printed that it ignores SIGTERM. */
const grandchildOf = (child: ChildProcess) =>
  new Promise<number>((resolve) => {
    let out = "";
    child.stdout?.on("data", (d: Buffer) => {
      out += d.toString("utf8");
      const m = /ready (\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    });
  });

async function launchStubborn(groupGraceMs: number, lifelineGraceMs?: number) {
  const { dir, entry } = await stubbornService();
  let child: ChildProcess | undefined;
  let grandchild!: Promise<number>;
  const launcher = hostServiceLauncher({
    loginEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" }),
    groupGraceMs,
    ...(lifelineGraceMs !== undefined && { lifelineGraceMs }),
    onSpawn: (c) => {
      child = c;
      grandchild = grandchildOf(c);
    },
  });
  const proc = await launcher.launch(
    {
      name: KEY,
      argv: [process.execPath, entry],
      cwd: dir,
      env: {},
      stateDir: dir,
      writeRoots: [],
      readRoots: [],
      unixSockets: [],
      tmpDir: dir,
    },
    signal(),
  );
  const gc = await grandchild;
  cleanups.push(async () => {
    try {
      process.kill(gc, "SIGKILL");
    } catch {}
  });
  cleanups.push(() => proc.stop(0));
  return { proc, child: child as ChildProcess, gc };
}

it("a grandchild ignoring SIGTERM is killed after the lifeline closes", async () => {
  // this program's own reaping waits a minute: only the guard's reaper can kill the grandchild
  // within the test, as when this program is dead
  const { proc, child, gc } = await launchStubborn(60_000, 200);
  // this program dies: the lifeline closes; the service exits on SIGTERM at once, its child not
  (child.stdio[3] as Writable).destroy();
  // the guard's reaper, outside the group, SIGKILLs what is left after the grace
  await untilGone(gc);
  expect(await proc.exited).toEqual({ code: null });
});

it("explicit stop kills a SIGTERM-ignoring grandchild after the leader exits", async () => {
  const { proc, gc } = await launchStubborn(60_000);
  await proc.stop(200);
  // the stop sent SIGKILL to the group although the service itself had exited on SIGTERM
  await untilGone(gc);
});

it.runIf(process.platform === "darwin")(
  "the start sweep kills a leftover process carrying the token after its leader is gone",
  async () => {
    const { dir, entry } = await stubbornService();
    // a host service of a run that died, started without a lifeline; then its leader dies too. Its
    // child shows the token (macOS shows no other process's environment, so on the command line)
    const token = TOKEN_A;
    const leader = spawn(process.execPath, [entry, token], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const pid = leader.pid as number;
    const gc = await grandchildOf(leader);
    cleanups.push(async () => {
      try {
        process.kill(gc, "SIGKILL");
      } catch {}
    });
    const records = join(dir, "run");
    recordHostProcess(records, KEY, { pid, pgid: pid, startMs: startOf(pid), entry, token });
    const exited = new Promise((resolve) => leader.once("exit", resolve));
    process.kill(pid, "SIGKILL");
    await exited;
    expect(sweepHostLeftovers(records)).toEqual([gc]);
    await untilGone(gc);
    expect(readdirSync(records)).toEqual([]);
  },
);

/** A record directory holding one record of `token`, started `startMs`. */
async function recordsOf(token: string, startMs = Date.now()) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cap-rec-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  recordHostProcess(dir, KEY, { pid: 500, pgid: 500, startMs, entry: "/x/main.cjs", token });
  return dir;
}
const recordingKill = (sent: number[]) =>
  ((pid: number) => {
    sent.push(pid);
    return true;
  }) as unknown as typeof process.kill;

it("the sweep leaves a reused pgid without the token alone", async () => {
  const dir = await recordsOf(TOKEN_A);
  const sent: number[] = [];
  const killed = sweepHostLeftovers(dir, {
    bootMs: () => 0,
    processes: () => [
      // the recorded pid and group id, now another process: no token, never touched
      { pid: 500, text: "/usr/bin/other --serve" },
      { pid: 501, text: "/usr/bin/other-child" },
      // another launch's token is not this record's
      { pid: 502, text: `node x //${TOKEN_B}` },
      // the record's token on a command line, or in an environment ps shows
      { pid: 503, text: `node --import=data:text/javascript,...%2F%2F${TOKEN_A} /x/main.cjs` },
      { pid: 504, text: `claude --resume HOME=/h CAPYBARA_HOST_SERVICE_TOKEN=${TOKEN_A}` },
    ],
    kill: recordingKill(sent),
  });
  expect(killed).toEqual([503, 504]);
  expect(sent).toEqual([503, 504]);
  expect(readdirSync(dir)).toEqual([]);
});

it("the sweep drops records from before the last boot", async () => {
  const dir = await recordsOf(TOKEN_A, 1_000_000);
  const sent: number[] = [];
  let listed = false;
  expect(
    sweepHostLeftovers(dir, {
      bootMs: () => 2_000_000_000,
      processes: () => {
        listed = true;
        return [{ pid: 503, text: `node //${TOKEN_A}` }];
      },
      kill: recordingKill(sent),
    }),
  ).toEqual([]);
  // nothing of that run can exist: no process is even looked at, and the record goes
  expect(listed).toBe(false);
  expect(sent).toEqual([]);
  expect(readdirSync(dir)).toEqual([]);
});

it("a ps failure does not block start", async () => {
  const dir = await recordsOf(TOKEN_A);
  const warnings: string[] = [];
  const sent: number[] = [];
  expect(
    sweepHostLeftovers(dir, {
      bootMs: () => 0,
      processes: () => {
        throw new Error("ps: operation not permitted");
      },
      kill: recordingKill(sent),
      warn: (l) => warnings.push(l),
    }),
  ).toEqual([]);
  expect(sent).toEqual([]);
  expect(warnings.join("\n")).toMatch(/Cannot read the process table.*operation not permitted/);
  // kept for the next start
  expect(readdirSync(dir)).toEqual([`${KEY}.json`]);
});

it("the lifeline reaper kills only the members it saw, as they were", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cap-reap-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const entry = join(dir, "idle.cjs");
  await writeFile(entry, "setInterval(() => {}, 1000);\n");
  const victim = spawn(process.execPath, [entry], { detached: true, stdio: "ignore" });
  const bystander = spawn(process.execPath, [entry], { detached: true, stdio: "ignore" });
  cleanups.push(async () => {
    victim.kill("SIGKILL");
    bystander.kill("SIGKILL");
  });
  // the snapshot as the guard takes it: `ps -axo pid=,pgid=,lstart=` lines
  const { execFileSync } = await import("node:child_process");
  const table = execFileSync("/bin/ps", ["-axo", "pid=,pgid=,lstart="], {
    encoding: "utf8",
    env: { LC_ALL: "C", TZ: "UTC0" },
  }).split("\n");
  const of = (pid: number) => table.find((l) => l.trim().split(/\s+/)[0] === String(pid)) as string;
  // the bystander's pid with another start time: a reused pid, never signalled
  const reused = of(bystander.pid as number).replace(/\d{4}\s*$/, "1999");
  const snapshot = [of(victim.pid as number), reused].join("\n");
  const victimGone = new Promise((resolve) => victim.once("exit", resolve));
  const reaper = spawn(process.execPath, ["-e", REAPER_SOURCE, snapshot, "0"], { stdio: "ignore" });
  await new Promise((resolve) => reaper.once("exit", resolve));
  await victimGone;
  // still running, not even a zombie (the process table leaves those out)
  expect(readProcessTable(bystander.pid as number)).toHaveLength(1);
});

it("relays frames and resends unacknowledged ones after reconnect", async () => {
  const { deviceDir, supervisor, sandboxed, host, consent } = await fixture();
  // a sandboxed service gets no event socket
  await serveServiceOp(
    supervisor,
    {
      op: "service.ensure",
      spec: { name: "browser.browser", entry: "main.js", args: [], files: { "main.js": b64("x") } },
    },
    signal(),
  );
  expect(sandboxed.calls[0]?.env[DEVICE_SERVICE_EVENT_SOCKET_ENV]).toBeUndefined();

  const sent: ServiceEventMessage[] = [];
  let connected = true;
  supervisor.setEventSink((m) => {
    if (!connected) return false;
    sent.push(m);
    return true;
  });
  // the first ensure notes the files as waiting for consent; the owner allows them
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.allow(KEY);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  const socketPath = host.calls[0]?.env[DEVICE_SERVICE_EVENT_SOCKET_ENV] as string;
  expect(socketPath).toBeDefined();

  // the service writes events on one connection; the device numbers them 1, 2, 3, … whatever
  // seq the service put in its frames
  const conn = createConnection(socketPath);
  cleanups.push(async () => conn.destroy());
  await new Promise<void>((resolve) => conn.once("connect", () => resolve()));
  const write = (seq: number, body: string) =>
    conn.write(encodeServiceEventFrame({ seq, body: new TextEncoder().encode(body) }));
  write(10, "one");
  write(20, "two");
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  expect(sent).toEqual([
    { op: "service.event", name: KEY, seq: 1, body: b64("one") },
    { op: "service.event", name: KEY, seq: 2, body: b64("two") },
  ]);
  // the provider acknowledged 1 (the kernel stored it); then the connection drops
  expect(
    await serveServiceOp(supervisor, { op: "service.event.ack", name: KEY, seq: 1 }, signal()),
  ).toEqual({ ok: true, result: null });
  connected = false;
  write(30, "three");
  const kept = join(deviceDir, "svc-host-events", KEY);
  const keptSeqs = async () =>
    (await readdir(kept)).filter((f) => /^\d+$/.test(f)).map((f) => Number(f));
  await vi.waitFor(async () => expect(await keptSeqs()).toEqual([2, 3]));
  expect(sent).toHaveLength(2);

  // a new connection gets what was not acknowledged, in seq order
  sent.splice(0);
  connected = true;
  supervisor.setEventSink((m) => {
    sent.push(m);
    return true;
  });
  await vi.waitFor(() => expect(sent.map((m) => m.seq)).toEqual([2, 3]));
  expect(sent[1]).toEqual({ op: "service.event", name: KEY, seq: 3, body: b64("three") });
  for (const seq of [2, 3])
    await serveServiceOp(supervisor, { op: "service.event.ack", name: KEY, seq }, signal());
  expect(await keptSeqs()).toEqual([]);

  // a malformed frame ends the writer's connection
  conn.write(Buffer.from([0, 0, 0, 2, 0x7b, 0x7d]));
  await new Promise<void>((resolve) => conn.once("close", () => resolve()));

  // numbering goes on across a stop and start of the service: no seq is used twice
  await serveServiceOp(supervisor, { op: "service.stop", name: KEY }, signal());
  await serveServiceOp(supervisor, hostEnsure(), signal());
  const again = createConnection(host.calls.at(-1)?.env[DEVICE_SERVICE_EVENT_SOCKET_ENV] as string);
  cleanups.push(async () => again.destroy());
  await new Promise<void>((resolve) => again.once("connect", () => resolve()));
  sent.splice(0);
  again.write(encodeServiceEventFrame({ seq: 1, body: new TextEncoder().encode("four") }));
  await vi.waitFor(() => expect(sent.map((m) => m.seq)).toEqual([4]));
  // an ack naming no service id is refused
  expect(
    await serveServiceOp(supervisor, { op: "service.event.ack", name: "../x", seq: 1 }, signal()),
  ).toMatchObject({ ok: false, error: { kind: "invalid" } });
});

it("resends unacknowledged events on a timer while connected, backing off", async () => {
  const { supervisor, host, consent } = await fixture({ eventResendMs: 50, watch: false });
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.allow(KEY);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  const sent: ServiceEventMessage[] = [];
  let onSent: (() => void) | undefined;
  const nextSend = () =>
    new Promise<void>((resolve) => {
      onSent = resolve;
    });
  supervisor.setEventSink((m) => {
    sent.push(m);
    const wake = onSent;
    onSent = undefined;
    wake?.();
    return true;
  });
  const conn = createConnection(host.calls[0]?.env[DEVICE_SERVICE_EVENT_SOCKET_ENV] as string);
  cleanups.push(async () => conn.destroy());
  await new Promise<void>((resolve) => conn.once("connect", () => resolve()));

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  cleanups.push(async () => {
    vi.useRealTimers();
  });
  const waitForTimer = async () => {
    while (vi.getTimerCount() === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  };

  // the provider's store failed: no ack comes, and the connection stays up
  const initial = nextSend();
  conn.write(encodeServiceEventFrame({ seq: 0, body: new TextEncoder().encode("x") }));
  await initial;
  await waitForTimer();
  expect(sent).toHaveLength(1);

  // each resend waits twice as long as the last: 50 -> 100 -> 200 ms, even with exact timers
  for (const [index, waitMs] of [50, 100, 200].entries()) {
    await vi.advanceTimersByTimeAsync(waitMs - 1);
    expect(sent).toHaveLength(index + 1);
    await vi.advanceTimersByTimeAsync(1);
    await waitForTimer();
    expect(sent).toHaveLength(index + 2);
  }
  expect(new Set(sent.map((m) => m.seq))).toEqual(new Set([1]));

  // a fresh live event near the end of the 400 ms wait is not resent on that tick, only on the next
  await vi.advanceTimersByTimeAsync(390);
  expect(sent).toHaveLength(4);
  const liveSecond = nextSend();
  conn.write(encodeServiceEventFrame({ seq: 0, body: new TextEncoder().encode("y") }));
  await liveSecond;
  expect(sent.at(-1)).toMatchObject({ seq: 2, body: b64("y") });

  await vi.advanceTimersByTimeAsync(10);
  await waitForTimer();
  expect(sent.slice(5).map((m) => m.seq)).toEqual([1]);

  await vi.advanceTimersByTimeAsync(799);
  expect(sent).toHaveLength(6);
  await vi.advanceTimersByTimeAsync(1);
  await waitForTimer();
  expect(sent.slice(6).map((m) => m.seq)).toEqual([1, 2]);

  // acknowledging the last pending event resets backoff to the base wait (50 ms, not 1600 ms)
  await serveServiceOp(supervisor, { op: "service.event.ack", name: KEY, seq: 1 }, signal());
  await serveServiceOp(supervisor, { op: "service.event.ack", name: KEY, seq: 2 }, signal());
  const liveThird = nextSend();
  conn.write(encodeServiceEventFrame({ seq: 0, body: new TextEncoder().encode("z") }));
  await liveThird;
  expect(sent.at(-1)).toMatchObject({ seq: 3, body: b64("z") });
  // the reset wait expires first (skipping seq 3 sent during it), then seq 3 resends after 50 ms
  await vi.advanceTimersByTimeAsync(50);
  await waitForTimer();
  expect(sent).toHaveLength(9);
  await vi.advanceTimersByTimeAsync(49);
  expect(sent).toHaveLength(9);
  await vi.advanceTimersByTimeAsync(1);
  await waitForTimer();
  expect(sent).toHaveLength(10);
  expect(sent.at(-1)).toMatchObject({ seq: 3, body: b64("z") });

  // once acknowledged, resends stop
  await serveServiceOp(supervisor, { op: "service.event.ack", name: KEY, seq: 3 }, signal());
  await vi.advanceTimersByTimeAsync(2_000);
  expect(sent).toHaveLength(10);
  supervisor.setEventSink(undefined);
});

it("switching the event sink mid-pass stops the stale resend and resets backoff", async () => {
  const { supervisor, host, consent } = await fixture({ eventResendMs: 50, watch: false });
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.allow(KEY);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  const firstSink: ServiceEventMessage[] = [];
  const secondSink: ServiceEventMessage[] = [];
  let onFirst: (() => void) | undefined;
  let switchOnFirst = false;
  supervisor.setEventSink((m) => {
    firstSink.push(m);
    if (switchOnFirst && m.seq === 1) {
      switchOnFirst = false;
      supervisor.setEventSink((next) => {
        secondSink.push(next);
        return true;
      });
    }
    const wake = onFirst;
    onFirst = undefined;
    wake?.();
    return true;
  });
  const conn = createConnection(host.calls[0]?.env[DEVICE_SERVICE_EVENT_SOCKET_ENV] as string);
  cleanups.push(async () => conn.destroy());
  await new Promise<void>((resolve) => conn.once("connect", () => resolve()));

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  cleanups.push(async () => {
    vi.useRealTimers();
  });
  const waitForTimer = async () => {
    while (vi.getTimerCount() === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  };

  for (const body of ["a", "b"]) {
    const delivered = new Promise<void>((resolve) => {
      onFirst = resolve;
    });
    conn.write(encodeServiceEventFrame({ seq: 0, body: new TextEncoder().encode(body) }));
    await delivered;
  }
  await waitForTimer();
  // advance past the first 50 ms resend (seq 1 is due; seq 2 arrived during that wait) so backoff
  // doubles to 100 ms and both seq 1 and seq 2 are due on the 100 ms tick
  await vi.advanceTimersByTimeAsync(50);
  await waitForTimer();
  expect(firstSink.map((m) => m.seq)).toEqual([1, 2, 1]);

  // switch sinks in the middle of the 100 ms tick, right after seq 1 is sent on the old sink
  switchOnFirst = true;
  await vi.advanceTimersByTimeAsync(100);
  await waitForTimer();
  // the stale pass stopped before seq 2; the new sink got the full backlog once
  expect(firstSink.map((m) => m.seq)).toEqual([1, 2, 1, 1]);
  expect(secondSink.map((m) => m.seq)).toEqual([1, 2]);

  // backoff on the new connection starts at 50 ms, not the old connection's 200 ms
  await vi.advanceTimersByTimeAsync(49);
  expect(secondSink).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  await waitForTimer();
  expect(secondSink.map((m) => m.seq)).toEqual([1, 2, 1, 2]);

  await serveServiceOp(supervisor, { op: "service.event.ack", name: KEY, seq: 1 }, signal());
  await serveServiceOp(supervisor, { op: "service.event.ack", name: KEY, seq: 2 }, signal());
  supervisor.setEventSink(undefined);
});
