import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEVICE_SERVICE_SOCKET_ENV,
  DEVICE_SERVICE_STATE_ENV,
  deviceServiceFilesDigest,
} from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { connectionDir } from "../src/connections.js";
import { HOST_CONSENT_FILE, HostConsentStore } from "../src/services/host-consent.js";
import { hostServiceLauncher, parseEnvZero } from "../src/services/host-launcher.js";
import { serveServiceOp } from "../src/services/ops.js";
import { type ServiceLauncher, ServiceSupervisor } from "../src/services/supervisor.js";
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
    ...(o.pollMs !== undefined && { hostConsentPollMs: o.pollMs }),
    ...(o.watch !== undefined && { hostConsentWatch: o.watch }),
    socketAliasRoot: join(root, "a"),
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
  const stateDir = join(deviceDir, "svc", KEY);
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
