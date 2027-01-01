import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import {
  DEVICE_SERVICE_EVENT_SOCKET_ENV,
  DEVICE_SERVICE_INSTALL_ENV,
  DEVICE_SERVICE_INSTALL_KEY_FILE,
  DEVICE_SERVICE_PLACEMENT_ENV,
  DEVICE_SERVICE_SOCKET_ENV,
  DEVICE_SERVICE_STATE_ENV,
  DEVICE_SERVICE_WORKSPACE_ENV,
  deviceServiceFilesDigest,
  encodeServiceEventFrame,
  encodeServiceMessage,
  parseServiceControlEnvelope,
  parseServiceRequestEnvelope,
  SERVICE_DISPATCH_GENERATION_FILE,
  type ServiceAdmission,
  ServiceMessageDecoder,
} from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import * as bootIdentity from "../src/boot-id.js";
import { connectionDir } from "../src/connections.js";
import { CONSENT_FILE, ConsentStore, validHostPath } from "../src/consent/consent-store.js";
import { deviceSandboxHome, osRoots } from "../src/exec/shared.js";
import { fixedRules } from "../src/rules/fixed.js";
import { effectiveWriteRoots } from "../src/rules/write-roots.js";
import { HostConsent } from "../src/services/host-consent.js";
import { HostContainment } from "../src/services/host-containment.js";
import type { ServiceEventMessage } from "../src/services/host-events.js";
import {
  HOST_SWEEP_PENDING_MESSAGE,
  hostServiceLauncher,
  parseEnvZero,
  REAPER_SOURCE,
  readProcessTable,
  recordHostProcess,
  sweepHostLeftovers,
  sweptHostLauncher,
} from "../src/services/host-launcher.js";
import { defaultInstallCacheRoot, type InstallCache } from "../src/services/install-cache.js";
import { serveServiceOp } from "../src/services/ops.js";
import { Placements } from "../src/services/placements.js";
import * as transport from "../src/services/supervisor/transport.js";
import {
  HOST_SERVICE_START_TIMEOUT_MS,
  type ServiceLauncher,
  ServiceSupervisor,
  serviceInstallRoot,
  serviceRoot,
} from "../src/services/supervisor.js";
import { macFixtureProcesses } from "./helpers/mac-fixture-processes.js";
import { bytes, echoLauncher, text } from "./service-fixture.js";

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
}));

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
});
const signal = () => AbortSignal.timeout(10_000);
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const KEY = "ext.agents";
const hostStop = {
  service: KEY,
  placementId: "p",
  machineId: "01234567-89ab-4abc-8123-456789abcdef",
};
const stopHost = { op: "service.stopHost", ...hostStop };

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(
  o: {
    warn?: (line: string) => void;
    verifyHostExit?: (service?: string) => boolean;
    hostLauncher?: ServiceLauncher;
    root?: string;
    pollMs?: number;
    watch?: boolean;
    machineId?: string;
    /** Another connection's directory to read the consent from. */
    consentDir?: string;
    installCache?: InstallCache;
    beforeLaunch?: () => Promise<void>;
    /** The clock of the remembered refusals. */
    now?: () => number;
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
  const consent = new ConsentStore(o.consentDir ?? connDir);
  const supervisor = new ServiceSupervisor({
    deviceDir,
    workspace,
    machineId: () => o.machineId,
    launcher: () => sandboxed.launcher,
    hostConsent: new HostConsent(consent),
    ...(o.warn && { warn: o.warn }),
    ...(o.verifyHostExit && { verifyHostExit: o.verifyHostExit }),
    hostLauncher: () => o.hostLauncher ?? host.launcher,
    ...(o.installCache && { installCache: o.installCache }),
    ...(o.pollMs !== undefined && { hostConsentPollMs: o.pollMs }),
    ...(o.watch !== undefined && { hostConsentWatch: o.watch }),
    socketAliasRoot: join(root, "a"),
    ...(o.eventResendMs !== undefined && { eventResendMs: o.eventResendMs }),
    ...(o.beforeLaunch && { beforeLaunch: o.beforeLaunch }),
  });
  cleanups.push(() => supervisor.stopAll({ includeHost: true, signal: signal() }));
  return { root, deviceDir, connDir, supervisor, sandboxed, host, consent };
}

function allow(consent: ConsentStore, _files?: Record<string, string>) {
  consent.set("hostServices", true);
}
const files = (main = "// agents v1") => ({ "main.js": main });
const digestOf = (f: Record<string, string>) =>
  deviceServiceFilesDigest(
    Object.fromEntries(Object.entries(f).map(([k, v]) => [k, new Uint8Array(Buffer.from(v))])),
  );
const hostEnsure = (f: Record<string, string> = files(), extra: Record<string, unknown> = {}) => ({
  op: "service.ensure",
  rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
  host: true,
  placement: { placementId: "p", generation: 1 },
  spec: {
    name: KEY,
    entry: Object.keys(f)[0],
    args: [],
    files: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, b64(v)])),
  },
  ...extra,
});

it("persists unseen stops, refuses stale placements and keeps the daemon alive", async () => {
  const { supervisor, host, consent, root } = await fixture();
  allow(consent);
  const tree = { service: KEY, placementId: "p", treeId: "unseen" };
  const stop = { kind: "stopTree", ...tree } as const;
  await expect(supervisor.control(stop, signal())).rejects.toThrow();
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({ ok: true });
  expect(host.calls[0]?.env[DEVICE_SERVICE_PLACEMENT_ENV]).toBe("p");
  expect(await supervisor.control(stop, signal())).toEqual(tree);
  expect(host.stopped).toBe(0);
  expect(supervisor.status(KEY).state).toBe("running");
  await supervisor.stop(KEY, signal());
  const restarted = (await fixture({ root })).supervisor;
  expect(await restarted.control(stop, signal())).toEqual(tree);
  await expect(restarted.control({ ...stop, placementId: "future" }, signal())).rejects.toThrow();
  for (let generation = 2; generation <= 6; generation++) {
    const placement = { placementId: `p${generation}`, generation };
    expect(
      await serveServiceOp(restarted, hostEnsure(files(), { placement }), signal()),
    ).toMatchObject({ ok: true });
    if (generation === 2) expect(await restarted.control(stop, signal())).toEqual(tree);
    expect(await serveServiceOp(restarted, hostEnsure(), signal())).toMatchObject({ ok: false });
  }
  await expect(restarted.control(stop, signal())).rejects.toThrow();
});
it("durably retires a qualified placement before delayed ensures and restart", async () => {
  const f = await fixture({ watch: false });
  allow(f.consent);
  const send = (s: typeof f.supervisor, body: unknown) => serveServiceOp(s, body, signal());
  expect(await send(f.supervisor, hostEnsure())).toMatchObject({ ok: true });
  const retiring = send(f.supervisor, stopHost);
  const delayed = send(f.supervisor, hostEnsure());
  expect(await retiring).toEqual({ ok: true, result: hostStop });
  expect(await delayed).toMatchObject({ ok: false });
  const restart = await fixture({ root: f.root, watch: false });
  expect(await send(restart.supervisor, stopHost)).toEqual({ ok: true, result: hostStop });
  expect(await send(restart.supervisor, hostEnsure())).toMatchObject({ ok: false });
  expect(restart.host.calls).toHaveLength(0);
  expect(
    await send(
      restart.supervisor,
      hostEnsure(files(), { placement: { generation: 2, placementId: "next" } }),
    ),
  ).toMatchObject({ ok: true });
  expect(await send(restart.supervisor, stopHost)).toEqual({ ok: true, result: hostStop });
  expect(restart.host.stopped).toBe(0);
});
it("rejects a sandbox ensure with files before it can stop a host or rewrite code", async () => {
  const f = await fixture({ watch: false });
  allow(f.consent);
  const start = await serveServiceOp(f.supervisor, hostEnsure(), signal());
  if (!start.ok) throw Error(start.error.message);
  const file = join((start.result as { codeDir: string }).codeDir, "main.js");
  const { host: _, placement: __, ...sandbox } = hostEnsure(files("// replacement"));
  expect(await serveServiceOp(f.supervisor, sandbox, signal())).toMatchObject({ ok: false });
  expect(f.host.stopped).toBe(0);
  expect(f.sandboxed.calls).toHaveLength(0);
  expect(readFileSync(file, "utf8")).toBe("// agents v1");
  expect(await serveServiceOp(f.supervisor, stopHost, signal())).toMatchObject({ ok: true });
  expect(await serveServiceOp(f.supervisor, sandbox, signal())).toMatchObject({ ok: true });
});
it.each([true, false])(
  "shutdown requires a verified sweep after a lost live snapshot (confirmed %s)",
  async (confirmed) => {
    const echo = echoLauncher();
    const token = TOKEN_A;
    const sweep = vi.fn((name?: string) => {
      expect(name).toBe(KEY);
      if (confirmed) store.confirmExit(KEY, token);
      return true;
    });
    const f = await fixture({
      watch: false,
      verifyHostExit: sweep,
      hostLauncher: {
        async launch(req, signal) {
          req.hostLifecycle?.begin(token);
          const proc = await echo.launcher.launch(req, signal);
          const exited = proc.exited.then(() => {
            throw Error("lost snapshot");
          });
          return {
            ...proc,
            exited,
            async stop(grace) {
              await proc.stop(grace);
              await exited;
            },
          };
        },
      },
    });
    const store = new Placements(f.deviceDir);
    allow(f.consent);
    expect(await serveServiceOp(f.supervisor, hostEnsure(), signal())).toMatchObject({ ok: true });
    const stop = f.supervisor.stopAll({ includeHost: true, signal: signal() });
    if (confirmed) await stop;
    else await expect(stop).rejects.toThrow(/unverified/);
    expect(sweep).toHaveBeenCalledOnce();
    if (!confirmed) {
      await expect(f.supervisor.stopAll({ includeHost: true })).rejects.toThrow(/unverified/);
      store.confirmExit(KEY, token);
    }
  },
);
it("cannot discharge a pending launch with a stale token or missing process record", async () => {
  const f = await fixture({ watch: false, verifyHostExit: () => true });
  allow(f.consent);
  const store = new Placements(f.deviceDir);
  store.install(KEY, { placementId: "p", generation: 1 }, digestOf(files()), "main.js");
  store.begin(KEY, "p", TOKEN_A);
  const dir = await recordsOf(TOKEN_B);
  expect(
    await sweepHostLeftovers(dir, {
      processes: () => [],
      sessions: () => [],
      confirmExit: (name, token) => store.confirmExit(name, token),
    }),
  ).toBeNull();
  expect(readdirSync(dir)).toEqual([`${KEY}.json`]);
  expect(await serveServiceOp(f.supervisor, stopHost, signal())).toMatchObject({ ok: false });
  expect(() => store.install(KEY, { placementId: "next", generation: 2 }, "d", "main.js")).toThrow(
    /unverified/,
  );
  store.confirmExit(KEY, TOKEN_A);
  expect(await serveServiceOp(f.supervisor, stopHost, signal())).toEqual({
    ok: true,
    result: hostStop,
  });
});
it("starts a host spec only after consent", async () => {
  const { deviceDir, supervisor, sandboxed, host, consent } = await fixture();
  const digest = digestOf(files());
  const refused = await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(refused).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", key: KEY, digest, reason: "disabled" },
  });
  // nothing started, nothing written
  expect(host.calls).toHaveLength(0);
  await expect(stat(join(deviceDir, "svc-files", KEY, "main.js"))).rejects.toThrow();

  allow(consent);
  const started = await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(started).toMatchObject({
    ok: true,
    result: { name: KEY, state: "running", filesDigest: digest },
  });
  // the host launcher started it, never the sandbox's
  expect(host.calls).toHaveLength(1);
  expect(sandboxed.calls).toHaveLength(0);
  const reply = await supervisor.request(KEY, bytes("hi"), { timeoutMs: 5000, signal: signal() });
  expect(text(reply)).toBe("echo:hi");
  // an ifRunning ensure (device-local's name-only spec) keeps the host service as it is
  expect(
    await serveServiceOp(
      supervisor,
      {
        op: "service.ensure",
        rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
        spec: { name: KEY },
        ifRunning: true,
      },
      signal(),
    ),
  ).toMatchObject({ ok: true, result: { state: "running", filesDigest: digest } });
  expect(host.calls).toHaveLength(1);
});

it("a host start on stored files checks the files on disk, not the digest it was sent", async () => {
  const { deviceDir, supervisor, host, consent } = await fixture();
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  await supervisor.stop(KEY, signal());
  // the stored files changed after the allowed start (something wrote the code directory)
  await writeFile(join(deviceDir, "svc-files", KEY, "main.js"), "// tampered");
  const { files: _files, ...noFiles } = hostEnsure().spec;
  const res = await serveServiceOp(
    supervisor,
    {
      op: "service.ensure",
      rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
      host: true,
      placement: { placementId: "p", generation: 1 },
      spec: noFiles,
      filesDigest: digestOf(files()),
    },
    signal(),
  );
  expect(res).toMatchObject({
    ok: false,
    error: { kind: "denied" },
  });
  expect(host.calls).toHaveLength(1);
  // a host filesDigest that is not the files' SDK digest is refused outright
  expect(
    await serveServiceOp(supervisor, hostEnsure(files(), { filesDigest: "sha256:v1" }), signal()),
  ).toMatchObject({ ok: false, error: { kind: "invalid" } });
});

it("keeps host services across stopAll({ includeHost: false }) and stops them with true", async () => {
  const { supervisor, consent } = await fixture();
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  await serveServiceOp(
    supervisor,
    {
      op: "service.ensure",
      rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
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
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.set("hostServices", false);
  // the owner reconcile (the program's periodic policy check) stops it
  await supervisor.reconcile(signal());
  expect(supervisor.status(KEY).state).toBe("stopped");
  expect(host.stopped).toBe(1);
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", key: KEY },
  });

  // a request after a revoke never reaches it, even before the next reconcile
  allow(consent);
  await supervisor.reconcile(signal());
  expect(supervisor.status(KEY).state).toBe("stopped");
  expect(host.calls).toHaveLength(1);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.set("hostServices", false);
  await expect(
    supervisor.request(KEY, bytes("x"), { timeoutMs: 5000, signal: signal() }),
  ).rejects.toThrow(/enabled locally/);
  expect(supervisor.status(KEY).state).toBe("stopped");
});

it("turning host services off stops host services and blocks the next start", async () => {
  const { supervisor, host, consent } = await fixture({ watch: false });
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(supervisor.status(KEY).state).toBe("running");
  consent.set("hostServices", false);
  // the owner reconcile (the program's periodic policy check) stops it
  await supervisor.reconcile(signal());
  expect(supervisor.status(KEY).state).toBe("stopped");
  expect(host.stopped).toBe(1);
  // the approval stands, but a start while off asks the combined question first
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", reason: "disabled" },
  });
  expect(host.calls).toHaveLength(1);
  consent.set("hostServices", true);
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: true,
    result: { state: "running" },
  });
});

it("turning host services off stops host services while disconnected", async () => {
  // the consent watch alone (no connection, so no owner reconcile)
  const { supervisor, host, consent } = await fixture({ pollMs: 50 });
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(supervisor.status(KEY).state).toBe("running");
  consent.set("hostServices", false);
  // a request in the moment before the watch stops it never reaches the process
  await expect(
    supervisor.request(KEY, bytes("x"), { timeoutMs: 5000, signal: signal() }),
  ).rejects.toThrow(/enabled locally/);
  expect(supervisor.status(KEY).state).toBe("stopped");
  // and the watch stops one with no request at all
  consent.set("hostServices", true);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(supervisor.status(KEY).state).toBe("running");
  consent.set("hostServices", false);
  await vi.waitFor(() => expect(supervisor.status(KEY).state).toBe("stopped"), {
    timeout: 5000,
  });
  expect(host.stopped).toBe(2);
});

it("a deadline during the old process's stop prevents the replacement launch", async () => {
  const stopping = deferred();
  const stopped = deferred();
  const host = echoLauncher();
  const { supervisor, consent } = await fixture({
    watch: false,
    hostLauncher: {
      async launch(req, sig) {
        const child = await host.launcher.launch(req, sig);
        return {
          ...child,
          async stop(grace) {
            stopping.resolve();
            await stopped.promise;
            await child.stop(grace);
          },
        };
      },
    },
  });
  allow(consent);
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({ ok: true });
  const updated = files("// new");
  allow(consent, updated);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const deadline = new AbortController();
  setTimeout(() => deadline.abort(new Error("Request deadline elapsed")), 100);
  const replacement = serveServiceOp(
    supervisor,
    hostEnsure(updated, { placement: { placementId: "p2", generation: 2 } }),
    deadline.signal,
  );
  try {
    await stopping.promise;
    await vi.advanceTimersByTimeAsync(100);
    expect(await replacement).toMatchObject({ error: { message: "Request deadline elapsed" } });
  } finally {
    vi.useRealTimers();
    stopped.resolve();
    await supervisor.stop(KEY, signal());
  }
  expect(host.calls).toHaveLength(1);
});

it("a deadline after launch admission preserves the successful launch result", async () => {
  const admitted = deferred();
  const proceed = deferred();
  const { supervisor, consent } = await fixture({
    watch: false,
    beforeLaunch: async () => {
      admitted.resolve();
      await proceed.promise;
    },
  });
  allow(consent);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const deadline = new AbortController();
  setTimeout(() => deadline.abort(new Error("Request deadline elapsed")), 100);
  const launch = serveServiceOp(supervisor, hostEnsure(), deadline.signal);
  try {
    await admitted.promise;
    await vi.advanceTimersByTimeAsync(100);
  } finally {
    vi.useRealTimers();
    proceed.resolve();
  }
  expect(await launch).toMatchObject({ ok: true, result: { state: "running" } });
});

it("the host start timeout bounds a stalled admitted launch and prevents a late spawn", async () => {
  const admitted = deferred();
  const proceed = deferred();
  const { supervisor, consent, host } = await fixture({
    watch: false,
    beforeLaunch: async () => {
      admitted.resolve();
      await proceed.promise;
    },
  });
  allow(consent);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const launch = serveServiceOp(supervisor, hostEnsure(), new AbortController().signal);
  try {
    await admitted.promise;
    await vi.advanceTimersByTimeAsync(HOST_SERVICE_START_TIMEOUT_MS);
    expect(await launch).toMatchObject({
      ok: false,
      error: { kind: "error", message: expect.stringContaining("did not start within") },
    });
  } finally {
    vi.useRealTimers();
    proceed.resolve();
    await supervisor.reconcile(signal());
  }
  expect(host.calls).toHaveLength(0);
});

it("refuses host entries with control or format characters", async () => {
  const { supervisor, host } = await fixture();
  for (const entry of [
    "main\n.js",
    "a\u202e.js",
    "\u001b[31m.js",
    "x\u2028y.js",
    "\u0085.js",
    "z\u200b.js",
  ]) {
    // with the files, and digest-only (where the entry need not be one of them)
    expect(
      await serveServiceOp(supervisor, hostEnsure({ [entry]: "// x" }), signal()),
    ).toMatchObject({ ok: false, error: { kind: "invalid" } });
    expect(
      await serveServiceOp(
        supervisor,
        {
          op: "service.ensure",
          rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
          host: true,
          placement: { placementId: "p", generation: 1 },
          spec: { name: KEY, entry, args: [] },
          filesDigest: digestOf(files()),
        },
        signal(),
      ),
    ).toMatchObject({ ok: false, error: { kind: "invalid" } });
  }
  expect(host.calls).toHaveLength(0);
});

it("a digest-only start without stored files answers files_needed before asking", async () => {
  const { supervisor, consent } = await fixture();
  const digestOnly = (digest: string) => ({
    op: "service.ensure",
    rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
    host: true,
    placement: { placementId: "p", generation: 1 },
    spec: { name: KEY, entry: "main.js", args: [] },
    filesDigest: digest,
  });
  expect(await serveServiceOp(supervisor, digestOnly(digestOf(files())), signal())).toMatchObject({
    ok: false,
    error: { kind: "files_needed" },
  });
  // stored files of another digest: a made-up digest never reaches a dialog either
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  await supervisor.stop(KEY, signal());
  consent.set("hostServices", false);
  expect(
    await serveServiceOp(supervisor, digestOnly(`sha256:${"9".repeat(64)}`), signal()),
  ).toMatchObject({ ok: false, error: { kind: "files_needed" } });
});

it("host-spec paths with empty, . or .. segments are refused", () => {
  for (const bad of [
    "",
    ".",
    "..",
    "a//b",
    "a/./b",
    "a/../b",
    "/abs.js",
    "a/",
    "./a.js",
    "../a.js",
  ])
    expect(validHostPath(bad), JSON.stringify(bad)).toBe(false);
  for (const good of ["main.js", "lib/a.js", "@scope/pkg/index.js", "a.b/c-d_e+f"])
    expect(validHostPath(good), good).toBe(true);
});

it("a digest-only start refuses the digest marker file as its entry", async () => {
  const { supervisor, consent } = await fixture();
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  await supervisor.stop(KEY, signal());
  expect(
    await serveServiceOp(
      supervisor,
      {
        op: "service.ensure",
        rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
        host: true,
        placement: { placementId: "p", generation: 1 },
        spec: { name: KEY, entry: ".files-digest", args: [] },
        filesDigest: digestOf(files()),
      },
      signal(),
    ),
  ).toMatchObject({
    ok: false,
    error: { kind: "invalid", message: expect.stringContaining("not one of its stored files") },
  });
});

it("a digest-only start refuses an entry that is not among the stored files", async () => {
  const { supervisor, consent, host } = await fixture();
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  await supervisor.stop(KEY, signal());
  const digestOnly = (entry: string) => ({
    op: "service.ensure",
    rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
    host: true,
    placement: { placementId: "p", generation: 1 },
    spec: { name: KEY, entry, args: [] },
    filesDigest: digestOf(files()),
  });
  expect(await serveServiceOp(supervisor, digestOnly("missing.js"), signal())).toMatchObject({
    ok: false,
    error: { kind: "invalid", message: expect.stringContaining("not one of its stored files") },
  });
  expect(await serveServiceOp(supervisor, digestOnly("main.js"), signal())).toMatchObject({
    ok: true,
    result: { state: "running" },
  });
  expect(host.calls).toHaveLength(2);
});

it("host paths keep to letters, digits and . _ - / @ +, at most 200", async () => {
  const { supervisor, consent } = await fixture();
  allow(consent);
  for (const f of [
    { "main file.js": "// x" },
    { "main.js": "// x", "lib/a b.js": "// y" },
    { "m$.js": "// x" },
    { [`${"a".repeat(198)}.js`]: "// x" },
  ])
    expect(await serveServiceOp(supervisor, hostEnsure(f), signal())).toMatchObject({
      ok: false,
      error: { kind: "invalid" },
    });
  expect(
    await serveServiceOp(supervisor, hostEnsure({ "lib/@scope/a+b_c-1.js": "// x" }), signal()),
  ).toMatchObject({ ok: true, result: { state: "running" } });
});

it("a consent file other users can write allows nothing", async () => {
  const { connDir, supervisor, consent } = await fixture();
  allow(consent);
  const { chmod } = await import("node:fs/promises");
  await chmod(join(connDir, CONSENT_FILE), 0o666);
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", reason: "unreadable" },
  });
});

it("host launch gets the login PATH and the real HOME", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cap-home-")));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const loginPath = `/opt/login/bin:${process.env.PATH ?? "/usr/bin:/bin"}`;
  const launcher = hostServiceLauncher({
    recordDir: join(home, "records"),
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
  allow(consent, f);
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
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.set("hostServices", false);
  await supervisor.exited(KEY);
  expect(supervisor.status(KEY).state).toBe("stopped");
  expect(host.stopped).toBe(1);
});

it("the consent file's change notification alone stops a revoked host service", async () => {
  // a poll that never comes during the test: the directory watch decides
  const { supervisor, host, consent } = await fixture({ pollMs: 3_600_000 });
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.set("hostServices", false);
  await supervisor.exited(KEY);
  expect(host.stopped).toBe(1);
});

it("a host ensure with NODE_OPTIONS in env is refused or ignored", async () => {
  const { supervisor, host, consent } = await fixture();
  allow(consent);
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
      DEVICE_SERVICE_PLACEMENT_ENV,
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
  allow(consent, f);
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
      rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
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
    // This host is a single detached process. Keep the actual token scan and both real PIDs.
    const sessions = () => macFixtureProcesses(pid);
    expect(await sweepHostLeftovers(records, { sessions, kill: killOnly(pid) })).toEqual([pid]);
    await gone;
    expect(await sweepHostLeftovers(records, { sessions, kill: killOnly(pid) })).toEqual([]);
    expect(readdirSync(records)).toEqual([]);
  },
);

it("a host child exits when its parent's lifeline closes", async () => {
  // The process-group fallback needs a pre-stop observation even after the child exits.
  await checkLifelineExit(new HostContainment("darwin"), "process-group", /observation/);
});

it("keeps the stop pending when the lifeline closes with a populated cgroup", async () => {
  const empty = vi.fn(() => false);
  const containment = new HostContainment("linux", {
    attach: (kind) => ({ kind, path: "/sys/fs/cgroup/test", inode: "42", device: "1" }),
    empty,
    release: () => {},
  });
  await checkLifelineExit(containment, "cgroup", /Host cgroup exit pending/);
  expect(empty).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "scope" }),
    expect.any(String),
    true,
  );
});

async function checkLifelineExit(
  containment: HostContainment,
  mode: "process-group" | "cgroup",
  expected: RegExp,
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cap-life-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const entry = join(dir, "main.cjs");
  // a service that never ends on its own
  await writeFile(entry, "setInterval(() => {}, 1000);\n");
  let child: ChildProcess | undefined;
  const records = join(dir, "run");
  const launcher = hostServiceLauncher({
    loginEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" }),
    containment,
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
  cleanups.push(async () => {
    await expect(proc.stop(0)).rejects.toThrow(expected);
  });
  // recorded while it runs
  expect(JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8"))).toMatchObject({
    containment: mode,
    pid: child?.pid,
    entry,
  });
  // this program dies: the kernel closes the lifeline's write end, as destroying it does here
  ((child as ChildProcess).stdio[3] as Writable).destroy();
  await expect(proc.exited).rejects.toThrow(expected);
  expect(child?.signalCode ?? child?.exitCode).not.toBeNull();
  expect(JSON.parse(readFileSync(join(records, `${KEY}.json`), "utf8")).observation).toBe(
    "pending",
  );
}

it("the per-connection consent file is outside every sandbox write root the device computes", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cap-reach-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const stateRoot = join(home, ".capybara", "device");
  const stateDir = connectionDir(stateRoot, "dev-a");
  const workDir = join(home, ".capybara", "devices", "dev-a");
  const workspace = join(home, ".capybara", "workspace", "dev-a");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(workDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const consentFile = new ConsentStore(stateDir).file;
  const fixed = fixedRules({
    home,
    stateDir: stateRoot,
    connectionDir: stateDir,
    otherConnectionDirs: [],
    ownFreeRoot: workspace,
  });
  const inside = (path: string, root: string) => path === root || path.startsWith(`${root}/`);
  // every write root the device hands a sandboxed command or service
  const roots = osRoots(workDir, workspace);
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
  // a write root that would contain it (the connection, the machine directory, the home's
  // ~/.capybara) is refused, and the deny list covers it (read and write)
  const { roots: kept, refused } = effectiveWriteRoots(
    {
      writeRoots: [stateDir, stateRoot, join(home, ".capybara")],
      privateHosts: [],
      publicNetwork: "open",
    },
    fixed,
  );
  expect(kept).toEqual([]);
  expect(refused.map((r) => r.reason)).toEqual(["denied", "denied", "denied"]);
  expect(fixed.denyRead.some((d) => inside(consentFile, d))).toBe(true);
});

// Real token scans must never match another test worker or a static string on the host.
const TOKEN_A = randomBytes(16).toString("hex");
const TOKEN_B = randomBytes(16).toString("hex");

function killOnly(fixturePid: number): typeof process.kill {
  return (pid, signal) => {
    if (pid !== fixturePid) throw Error("Unexpected process outside the fixture");
    return process.kill(pid, signal);
  };
}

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
    expect(await sweepHostLeftovers(records, { kill: killOnly(gc) })).toEqual([gc]);
    await untilGone(gc);
    expect(await sweepHostLeftovers(records, { kill: killOnly(gc) })).toEqual([]);
    expect(readdirSync(records)).toEqual([]);
  },
);

/** A record directory holding one record of `token`, started `startMs`. */
async function recordsOf(token: string, startMs = Date.now()) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cap-rec-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  recordHostProcess(dir, KEY, {
    pid: 500,
    pgid: 500,
    startMs,
    observation: "quiesced",
    entry: "/x/main.cjs",
    token,
  });
  return dir;
}
const recordingKill = (sent: number[]) =>
  ((pid: number) => {
    sent.push(pid);
    return true;
  }) as unknown as typeof process.kill;

it("withholds exit on uncertain scans and on a tracked helper after a session change", async () => {
  const dir = await recordsOf(TOKEN_A);
  const rec = join(dir, `${KEY}.json`);
  let rows = [{ pid: 701, ppid: 1, pgid: 701, sid: 500 }];
  let confirmed = false;
  const run = () =>
    sweepHostLeftovers(dir, {
      sessions: () => rows,
      processes: () => [],
      confirmExit: () => {
        confirmed = true;
      },
    });
  expect(await run()).toBeNull();
  expect(JSON.parse(readFileSync(rec, "utf8")).tracked).toContain(701);
  rows = [{ pid: 701, ppid: 1, pgid: 701, sid: 701 }];
  expect(await run()).toBeNull();
  expect(
    await sweepHostLeftovers(dir, {
      sessions: () => {
        throw Error("incomplete");
      },
      processes: () => [],
    }),
  ).toBeNull();
  expect(confirmed).toBe(false);
  rows = [];
  expect(await run()).toEqual([]);
  expect(confirmed).toBe(true);
});
it("the sweep leaves a reused pgid without the token alone", async () => {
  const dir = await recordsOf(TOKEN_A);
  const sent: number[] = [];
  const killed = await sweepHostLeftovers(dir, {
    sessions: () => [],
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
  expect(readdirSync(dir)).toHaveLength(1);
  expect(await sweepHostLeftovers(dir, { processes: () => [], sessions: () => [] })).toEqual([]);
  expect(readdirSync(dir)).toEqual([]);
});
it("a signal alone never erases an unverified record", async () => {
  const dir = await recordsOf(TOKEN_A, 1000000);
  const processes = () => [{ pid: 503, text: `node //${TOKEN_A}` }];
  expect(
    await sweepHostLeftovers(dir, { processes, sessions: () => [], kill: recordingKill([]) }),
  ).toEqual([503]);
  expect(readdirSync(dir)).toHaveLength(1);
});

it("a ps failure does not block start, but keeps host services off", async () => {
  const dir = await recordsOf(TOKEN_A);
  const warnings: string[] = [];
  const sent: number[] = [];
  expect(
    await sweepHostLeftovers(dir, {
      processes: () => {
        throw new Error("ps: operation not permitted");
      },
      kill: recordingKill(sent),
      warn: (l) => warnings.push(l),
    }),
  ).toBeNull();
  expect(sent).toEqual([]);
  expect(warnings.join("\n")).toMatch(/Cannot read the process table.*operation not permitted/);
  // kept for the next start
  expect(readdirSync(dir)).toEqual([`${KEY}.json`]);
});

// #1556 e5: the kernel forgets the old run's placements on a new run, so no host service may
// start beside a leftover the sweep could not see
it("a host launch waits for a successful sweep and tries it again on each launch", async () => {
  const launched: string[] = [];
  const inner = {
    launch: async (req: { name: string }) => {
      launched.push(req.name);
      return {} as never;
    },
  } as unknown as Parameters<typeof sweptHostLauncher>[0];
  let ps = false;
  let sweeps = 0;
  const launcher = sweptHostLauncher(inner, () => {
    sweeps++;
    return ps;
  });
  const req = { name: KEY } as unknown as Parameters<typeof inner.launch>[0];
  await expect(launcher.launch(req, new AbortController().signal)).rejects.toThrow(
    HOST_SWEEP_PENDING_MESSAGE,
  );
  expect(launched).toEqual([]);
  ps = true;
  await launcher.launch(req, new AbortController().signal);
  await launcher.launch(req, new AbortController().signal);
  expect(launched).toEqual([KEY, KEY]);
  // once swept, never again
  expect(sweeps).toBe(2);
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
      rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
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
  allow(consent);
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
  expect(await serveServiceOp(supervisor, stopHost, signal())).toEqual({
    ok: true,
    result: hostStop,
  });
  await serveServiceOp(
    supervisor,
    hostEnsure(files(), { placement: { placementId: "next", generation: 2 } }),
    signal(),
  );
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

/** A host service with events on, a sink recording what it is sent, and fake timers. */
async function eventsOn() {
  const { supervisor, host, consent } = await fixture({ eventResendMs: 50, watch: false });
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  const conn = createConnection(host.calls[0]?.env[DEVICE_SERVICE_EVENT_SOCKET_ENV] as string);
  cleanups.push(async () => {
    conn.destroy();
  });
  await new Promise<void>((resolve) => conn.once("connect", () => resolve()));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  cleanups.push(async () => {
    vi.useRealTimers();
  });
  const waitForTimer = async () => {
    while (vi.getTimerCount() === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const ack = (seq: number) =>
    serveServiceOp(supervisor, { op: "service.event.ack", name: KEY, seq }, signal());
  return { supervisor, conn, waitForTimer, ack };
}

it("resends a failed store on a live connection: by a probe, or at once when proven", async () => {
  const { supervisor, conn, waitForTimer, ack } = await eventsOn();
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
  const write = async (body: string) => {
    const delivered = nextSend();
    conn.write(encodeServiceEventFrame({ seq: 0, body: new TextEncoder().encode(body) }));
    await delivered;
  };

  // seq 1's store fails and nothing follows: after a quiet wait, one probe
  await write("x");
  await waitForTimer();
  await vi.advanceTimersByTimeAsync(50);
  await waitForTimer();
  expect(sent.map((m) => m.seq)).toEqual([1, 1]);
  // the probe is not answered (a stalled provider): no second one, however long
  await vi.advanceTimersByTimeAsync(5_000);
  expect(sent).toHaveLength(2);

  // the probe was stored and acknowledged; seq 2 is acknowledged too
  await ack(1);
  await write("y");
  await ack(2);

  // seq 3's store fails, seq 4 is acknowledged: seq 3 is proven failed, resent on the next pass
  await write("z");
  await write("w");
  await ack(4);
  await vi.advanceTimersByTimeAsync(50);
  await waitForTimer();
  expect(sent.map((m) => m.seq)).toEqual([1, 1, 2, 3, 4, 3]);

  // once acknowledged, resends stop
  await ack(3);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(sent).toHaveLength(6);
  supervisor.setEventSink(undefined);
});

it("switching the event sink mid-resend stops the stale pass and resets the wait", async () => {
  const { supervisor, conn, waitForTimer, ack } = await eventsOn();
  const firstSink: ServiceEventMessage[] = [];
  const secondSink: ServiceEventMessage[] = [];
  let onFirst: (() => void) | undefined;
  let switchOnResend = false;
  const second = (m: ServiceEventMessage) => {
    secondSink.push(m);
    return true;
  };
  supervisor.setEventSink((m) => {
    firstSink.push(m);
    if (switchOnResend && m.seq === 1) {
      switchOnResend = false;
      supervisor.setEventSink(second);
    }
    const wake = onFirst;
    onFirst = undefined;
    wake?.();
    return true;
  });
  for (const body of ["a", "b"]) {
    const delivered = new Promise<void>((resolve) => {
      onFirst = resolve;
    });
    conn.write(encodeServiceEventFrame({ seq: 0, body: new TextEncoder().encode(body) }));
    await delivered;
  }
  await waitForTimer();
  // seq 2 acknowledged: seq 1's store failed; its resend on the first sink switches sinks
  await ack(2);
  switchOnResend = true;
  await vi.advanceTimersByTimeAsync(50);
  await waitForTimer();
  expect(firstSink.map((m) => m.seq)).toEqual([1, 2, 1]);
  // the new connection gets what is kept and unacknowledged, once
  await vi.waitFor(() => expect(secondSink.map((m) => m.seq)).toEqual([1]));

  // on the new connection the wait starts again at 50 ms: a quiet wait, then the probe
  await waitForTimer();
  await vi.advanceTimersByTimeAsync(50);
  await waitForTimer();
  expect(secondSink.map((m) => m.seq)).toEqual([1, 1]);

  await ack(1);
  supervisor.setEventSink(undefined);
});

it("qualifies host stops before touching an installed or replacing daemon", async () => {
  const checked: (string | undefined)[] = [];
  let swept = true;
  const f = await fixture({
    watch: false,
    verifyHostExit: (name) => {
      checked.push(name);
      return swept;
    },
  });
  const send = (body: unknown) => serveServiceOp(f.supervisor, body, signal());
  allow(f.consent);
  expect(await send(stopHost)).toMatchObject({ ok: false });
  expect(await send(hostEnsure())).toMatchObject({ ok: true });
  for (const bad of [
    { op: "service.stop", name: KEY },
    { ...stopHost, placementId: "future" },
    { ...stopHost, name: KEY },
    { ...stopHost, machineId: "wrong" },
  ])
    expect(await send(bad)).toMatchObject({ ok: false });
  expect(f.host.stopped).toBe(0);
  const replacement = send(
    hostEnsure(files(), { placement: { generation: 2, placementId: "new" } }),
  );
  const delayed = send(stopHost);
  expect(await replacement).toMatchObject({ ok: true });
  expect(await delayed).toEqual({ ok: true, result: hostStop });
  expect(checked).toEqual([KEY]);
  expect(f.host.stopped).toBe(1);
  expect(f.supervisor.status(KEY).state).toBe("running");
  swept = false;
  const current = { ...hostStop, placementId: "new" };
  expect(await send({ op: "service.stopHost", ...current })).toMatchObject({ ok: false });
  expect(f.host.stopped).toBe(2);
  swept = true;
  expect(await send({ op: "service.stopHost", ...current })).toEqual({ ok: true, result: current });
  expect(await send({ op: "service.stop", name: KEY })).toMatchObject({ ok: false });
  expect(checked).toEqual([KEY, KEY, KEY]);
  const restart = await fixture({ root: f.root, watch: false, verifyHostExit: () => true });
  expect(await serveServiceOp(restart.supervisor, stopHost, signal())).toEqual({
    ok: true,
    result: hostStop,
  });
  expect(restart.host.calls).toHaveLength(0);
});

it.each(["withdraw", "stop", "dispose"])(
  "settles outstanding queues when %s comes first without reviving the daemon",
  async (first) => {
    const { deviceDir, supervisor, host, consent, root } = await fixture({ watch: false });
    allow(consent);
    await serveServiceOp(supervisor, hostEnsure(), signal());
    const tree = { service: KEY, placementId: "p", treeId: "owed" };
    const stop = { kind: "stopTree", ...tree } as const;
    new Placements(deviceDir).reserve(tree);
    if (first === "stop") expect(await supervisor.control(stop, signal())).toEqual(tree);
    consent.set("hostServices", false);
    if (first === "dispose") await supervisor.stopAll({ includeHost: true });
    else await supervisor.stopHosts(signal());
    expect(host.stopped).toBe(1);
    const restarted = await fixture({ root, watch: false });
    expect(await restarted.supervisor.control(stop, signal())).toEqual(tree);
    expect(restarted.host.calls).toHaveLength(0);
    const store = new Placements(deviceDir);
    store.install(KEY, { placementId: "next", generation: 2 }, "digest", "entry");
    expect(store.read(KEY)?.placementId).toBe("next");
  },
);
it.each(["retry", "current", "withdraw", "abort", "disconnect"])(
  "rechecks the connection and authority after dispatch fsync (%s)",
  async (mode) => {
    const f = await fixture({ watch: false });
    allow(f.consent);
    const name = "local-agents.agents";
    const ensure = hostEnsure();
    ensure.spec.name = name;
    expect(await serveServiceOp(f.supervisor, ensure, signal())).toMatchObject({ ok: true });
    const tree = { service: name, placementId: "p", treeId: "dispatch" } as const;
    const store = new Placements(f.deviceDir);
    if (mode === "retry") store.reserve(tree);
    const ctl = new AbortController();
    const frames: Uint8Array[] = [];
    const dial = vi
      .spyOn(f.supervisor as unknown as { dial(): Promise<unknown> }, "dial")
      .mockResolvedValue({
        write(frame: Uint8Array) {
          frames.push(frame);
          throw Error("write attempted");
        },
        destroy() {},
      });
    const original = Placements.prototype.dispatch;
    const connection = new AbortController();
    const dispatch = vi.spyOn(Placements.prototype, "dispatch").mockImplementationOnce(function (
      this: Placements,
      work,
    ) {
      const cancel = original.call(this, work);
      if (mode === "disconnect") connection.abort(Error("disconnected"));
      if (mode === "withdraw") f.consent.set("hostServices", false);
      if (mode === "abort") ctl.abort(Error("aborted"));
      return cancel;
    });
    const path = join(f.deviceDir, "svc-host", name, SERVICE_DISPATCH_GENERATION_FILE);
    try {
      const issue = (launchSignal: AbortSignal) =>
        f.supervisor.request(name, bytes("x"), {
          signal: ctl.signal,
          timeoutMs: 5000,
          launchSignal,
          admission: {
            ...tree,
            initiator: "agent",
            agent: "claude",
            mode: "auto",
            modeDigest: "a".repeat(64),
            orgId: "org",
            accountId: "owner",
            deviceId: "device",
            conversationId: "conversation",
            taskId: "task",
            root: "~/project",
            cwd: "~/project/work",
            action: { kind: "launch", messageId: "m" },
          },
        });
      await expect(issue(connection.signal)).rejects.toThrow(
        mode === "abort"
          ? /aborted/
          : mode === "disconnect"
            ? /disconnected/
            : mode === "withdraw"
              ? /withdrawn/
              : /write attempted/,
      );
      expect(dispatch).toHaveBeenCalledOnce();
      if (mode === "disconnect") {
        // Even a fresh socket cannot replay the exact tree that failed before its first write.
        const next = new AbortController();
        await expect(issue(next.signal)).rejects.toThrow("Tree is terminal");
        expect(await f.supervisor.control({ kind: "stopTree", ...tree }, signal())).toEqual(tree);
        await expect(issue(next.signal)).rejects.toThrow("Tree is terminal");
        expect(dial).toHaveBeenCalledOnce();
        expect(f.host.stopped).toBe(0);
      }
      if (mode === "current") {
        const first = readFileSync(path, "utf8");
        await expect(issue(connection.signal)).rejects.toThrow(/write attempted/);
        expect(readFileSync(path, "utf8")).toBe(first);
        const next = new AbortController();
        await expect(issue(next.signal)).rejects.toThrow(/write attempted/);
        const replacement = readFileSync(path, "utf8");
        expect(replacement).not.toBe(first);
        connection.abort();
        expect(readFileSync(path, "utf8")).toBe(replacement);
        await expect(issue(connection.signal)).rejects.toThrow();
        expect(
          frames.map(
            (frame) => JSON.parse(Buffer.from(frame).subarray(4).toString()).dispatchGeneration,
          ),
        ).toEqual([first, first, replacement]);
        // Restore the real control channel so shutdown can collect the exact tree receipt.
        dial.mockRestore();
        const stopped = f.supervisor.stopHosts(signal());
        expect(() => readFileSync(path)).toThrow(/ENOENT/);
        await stopped;
        return;
      }
    } finally {
      dispatch.mockRestore();
      dial.mockRestore();
    }
    const ambiguous = mode === "retry";
    expect(frames).toHaveLength(ambiguous ? 1 : 0);
    if (ambiguous) {
      expect(
        JSON.parse(
          Buffer.from(frames[0] as Uint8Array)
            .subarray(4)
            .toString(),
        ).admission,
      ).not.toHaveProperty("deadline");
      expect(readFileSync(path, "utf8")).toMatch(/^[a-f0-9-]{36}$/);
      connection.abort();
    }
    expect(() => readFileSync(path)).toThrow(/ENOENT/);
    expect(store.read(name)?.pending).toEqual(ambiguous ? [tree.treeId] : []);
    expect(store.read(name)?.stopped).toEqual(ambiguous ? [] : [tree.treeId]);
  },
);
it.each(["failed dial", "crash", "retry"])(
  "recovers only provably unsent reservations after %s",
  async (mode) => {
    const f = await fixture({ watch: false });
    allow(f.consent);
    await serveServiceOp(f.supervisor, hostEnsure(), signal());
    const tree = { service: KEY, placementId: "p", treeId: "dial" };
    const store = new Placements(f.deviceDir);
    if (mode === "crash") {
      store.reserve(tree, true);
      f.host.exitAll(1);
      await f.supervisor.exited(KEY);
    } else {
      if (mode === "retry") store.reserve(tree);
      const dial = vi
        .spyOn(f.supervisor as unknown as { dial(): Promise<never> }, "dial")
        .mockRejectedValueOnce(Error("dial failed"));
      await expect(
        f.supervisor.request(KEY, bytes("x"), {
          signal: signal(),
          timeoutMs: 5000,
          admission: tree as ServiceAdmission,
        }),
      ).rejects.toThrow("dial failed");
      dial.mockRestore();
      if (mode === "retry") {
        f.host.exitAll(1);
        await f.supervisor.exited(KEY);
      }
    }
    f.consent.set("hostServices", false);
    if (mode === "failed dial") await f.supervisor.stopHosts(signal());
    const restarted = await fixture({ root: f.root, watch: false });
    const rotate = () =>
      store.install(KEY, { placementId: "next", generation: 2 }, "digest", "entry");
    if (mode === "retry") {
      await expect(restarted.supervisor.stopHosts(signal())).rejects.toThrow(/pending/);
      expect(rotate).toThrow(/unsettled/);
      await expect(restarted.supervisor.stopAll({ includeHost: true })).rejects.toThrow(/pending/);
      store.settled(tree);
    } else {
      await restarted.supervisor.stopHosts(signal());
      expect(await restarted.supervisor.control({ kind: "stopTree", ...tree }, signal())).toEqual(
        tree,
      );
      expect(() => store.reserve(tree)).toThrow(/terminal/);
      rotate();
    }
    expect(restarted.host.calls).toHaveLength(0);
  },
);
it("requires a private exact daemon receipt and clean sweep after losing a stop reply", async () => {
  let gone = false;
  const f = await fixture({ watch: false, verifyHostExit: () => gone });
  allow(f.consent);
  await serveServiceOp(f.supervisor, hostEnsure(), signal());
  const tree = { service: KEY, placementId: "p", treeId: "pending" };
  const store = new Placements(f.deviceDir);
  store.reserve(tree);
  store.fence(tree);
  f.host.exitAll(1);
  await f.supervisor.exited(KEY);
  f.consent.set("hostServices", false);
  const restart = await fixture({ root: f.root, watch: false, verifyHostExit: () => gone });
  const cleanup = () => restart.supervisor.stopHosts(signal());
  await expect(cleanup()).rejects.toThrow(/sweep/);
  gone = true;
  await expect(cleanup()).rejects.toThrow(/pending/);
  const hash = (id: string) => createHash("sha256").update(id).digest("hex");
  const dir = join(f.deviceDir, "svc-host", KEY, ".cap-tree-stops", hash("p"));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, hash(tree.treeId));
  await writeFile(path, JSON.stringify({ ...tree, treeId: "wrong" }), { mode: 0o600 });
  await expect(cleanup()).rejects.toThrow(/pending/);
  await writeFile(path, JSON.stringify(tree));
  await cleanup();
  expect(await restart.supervisor.control({ kind: "stopTree", ...tree }, signal())).toEqual(tree);
  expect(restart.host.calls).toHaveLength(0);
  store.install(KEY, { placementId: "new", generation: 2 }, "digest", "entry");
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
});
it("cannot retain an old host across local off/on even when both notifications coalesce", async () => {
  const f = await fixture({ watch: false });
  allow(f.consent);
  await serveServiceOp(f.supervisor, hostEnsure(), signal());
  f.consent.set("outsideSandbox", true);
  await f.supervisor.stopRevokedHostServices();
  expect(f.host.stopped).toBe(0);
  f.consent.set("hostServices", false);
  allow(f.consent);
  await f.supervisor.stopRevokedHostServices();
  expect(f.host.stopped).toBe(1);
});
it("cannot launch a pending host across off/on", async () => {
  const f = await fixture({
    watch: false,
    beforeLaunch: async () => {
      f.consent.set("hostServices", false);
      allow(f.consent);
    },
  });
  allow(f.consent);
  expect(await serveServiceOp(f.supervisor, hostEnsure(), signal())).toMatchObject({ ok: false });
  expect(f.host.calls).toHaveLength(0);
});

it("fences all queues before disposal dials and keeps missing receipts owed", async () => {
  const f = await fixture({ watch: false });
  allow(f.consent);
  await serveServiceOp(f.supervisor, hostEnsure(), signal());
  const store = new Placements(f.deviceDir);
  const trees = ["first", "second"].map((treeId) => ({ service: KEY, placementId: "p", treeId }));
  for (const tree of trees) store.reserve(tree);
  const snapshots: string[][] = [];
  const dial = vi
    .spyOn(f.supervisor as unknown as { dial(): Promise<never> }, "dial")
    .mockImplementation(async () => {
      snapshots.push(store.read(KEY)?.stopping ?? []);
      throw Error("lost stop");
    });
  await expect(f.supervisor.stopAll({ includeHost: true })).rejects.toThrow(/pending/);
  dial.mockRestore();
  expect(snapshots).toEqual([
    ["first", "second"],
    ["first", "second"],
  ]);
  expect(f.host.stopped).toBe(1);
  await expect(f.supervisor.stopAll({ includeHost: true })).rejects.toThrow(/pending/);
  for (const tree of trees) store.settled(tree);
});

it("rejects prior-boot placement replay and same-boot exit claims, including after replacement", async () => {
  const f = await fixture({ watch: false });
  allow(f.consent);
  const store = new Placements(f.deviceDir);
  store.install(KEY, { placementId: "p", generation: 1 }, digestOf(files()), "main.js", "old");
  store.begin(KEY, "p", TOKEN_A);
  store.confirmExit(KEY, TOKEN_A);
  const entry = store.read(KEY);
  await writeFile(
    join(f.deviceDir, "placements", `${KEY}.json`),
    JSON.stringify({ ...entry, bootId: "01234567-89ab-4abc-8123-456789abcdef" }),
  );
  const restarted = await fixture({ root: f.root, watch: false, machineId: "old" });
  const work = { service: KEY, placementId: "p" };
  expect(restarted.supervisor.debtExit("old", work)).toBe(false);
  expect(await serveServiceOp(restarted.supervisor, hostEnsure(), signal())).toMatchObject({
    ok: false,
  });
  expect(restarted.host.calls).toHaveLength(0);
  expect(
    await serveServiceOp(
      restarted.supervisor,
      hostEnsure(files(), { placement: { generation: 2, placementId: "next" } }),
      signal(),
    ),
  ).toMatchObject({ ok: true });
  expect(restarted.supervisor.debtExit("old", work)).toBe(false);
});

// The wire currently admits only local-agents. Exercise the publication boundary
// directly to check that another host directory never borrows its marker file.
function publisher(supervisor: ServiceSupervisor) {
  const service = supervisor as unknown as {
    publishGeneration(dir: string, signal: AbortSignal): string;
  };
  return service.publishGeneration.bind(service);
}
const markerPath = (dir: string) => join(dir, SERVICE_DISPATCH_GENERATION_FILE);

it("publishes the same dispatch generation in both host directories and fences both on disconnect", async () => {
  vi.spyOn(bootIdentity, "currentBootId").mockReturnValue(hostStop.machineId);
  const warn = vi.fn();
  const f = await fixture({ watch: false, warn });
  allow(f.consent);
  const publish = publisher(f.supervisor);
  const dirs = [
    join(f.deviceDir, "svc-host", KEY),
    join(f.deviceDir, "svc-host", "other.agents"),
  ] as const;
  const first = new AbortController();
  const next = new AbortController();
  for (const name of [KEY, "other.agents"]) {
    const ensure = hostEnsure();
    ensure.spec.name = name;
    expect(await serveServiceOp(f.supervisor, ensure, signal())).toMatchObject({ ok: true });
  }
  const markers = dirs.map(markerPath);
  const ids = dirs.map((dir) => publish(dir, first.signal));
  expect(new Set(ids).size).toBe(1);
  expect(markers.map((path) => readFileSync(path, "utf8"))).toEqual(ids);
  const id = publish(dirs[0], next.signal);
  expect(() => publish(dirs[1], first.signal)).toThrow(/Superseded/);
  first.abort();
  expect(id).not.toBe(ids[0]);
  expect(() => readFileSync(markerPath(dirs[1]))).toThrow(/ENOENT/);
  expect(publish(dirs[1], next.signal)).toBe(id);
  next.abort();
  for (const path of markers) expect(() => readFileSync(path)).toThrow(/ENOENT/);
  expect(f.host.stopped).toBe(0);
  expect(warn).not.toHaveBeenCalled();
});

it("sweeps stale dispatch markers on startup without following service directory symlinks", async () => {
  const f = await fixture({ watch: false });
  const host = join(f.deviceDir, "svc-host");
  const stale = join(host, KEY);
  await mkdir(stale, { recursive: true });
  await writeFile(markerPath(stale), "old");
  await writeFile(markerPath(f.root), "outside");
  await fs.promises.symlink(f.root, join(host, "outside.service"));
  await fixture({ root: f.root, watch: false });
  expect(() => readFileSync(markerPath(stale))).toThrow(/ENOENT/);
  expect(readFileSync(markerPath(f.root), "utf8")).toBe("outside");
});

it.each([
  ["stopAll", false],
  ["stopHosts", false],
  ["stopHosts", true],
] as const)(
  "%s reports dispatch invalidation failure once without a second cleanup (throwing logger: %s)",
  async (method, throws) => {
    vi.spyOn(bootIdentity, "currentBootId").mockReturnValue(hostStop.machineId);
    const warn = vi.fn(() => {
      if (throws) throw Error("log unavailable");
    });
    const f = await fixture({ watch: false, warn });
    allow(f.consent);
    expect(await serveServiceOp(f.supervisor, hostEnsure(), signal())).toMatchObject({ ok: true });
    const dir = join(f.deviceDir, "svc-host", KEY);
    const connection = new AbortController();
    const id = publisher(f.supervisor)(dir, connection.signal);
    const all = vi.spyOn(f.supervisor, "stopAll");
    const hosts = vi.spyOn(f.supervisor, "stopHosts");
    // Fail the marker's parent check before a later discard sees an empty generation.
    const stat = vi.spyOn(fs, "lstatSync").mockImplementationOnce(() => {
      throw Error("simulated filesystem failure");
    });
    try {
      const stopping =
        method === "stopAll"
          ? f.supervisor.stopAll({ includeHost: true, signal: signal() })
          : f.supervisor.stopHosts(signal());
      connection.abort();
      await stopping;
      expect(stat.mock.calls[0]?.[0]).toBe(join(f.deviceDir, "svc-host"));
    } finally {
      stat.mockRestore();
    }
    expect(readFileSync(markerPath(dir), "utf8")).toBe(id);
    expect(all).toHaveBeenCalledTimes(method === "stopAll" ? 1 : 0);
    expect(hosts).toHaveBeenCalledTimes(method === "stopHosts" ? 1 : 0);
    expect(f.host.stopped).toBe(1);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/cannot invalidate.*dispatch/i),
    );
  },
);

it.each(["rotate", "stop", "throw first", "throw stopped", "throw pending"])(
  "tries atomic invalidation before stopping hosts when unlink and truncate fail (%s)",
  async (mode) => {
    vi.spyOn(bootIdentity, "currentBootId").mockReturnValue(hostStop.machineId);
    const pending = mode === "throw pending";
    const throwAt = mode === "throw first" ? 1 : mode === "throw stopped" || pending ? 2 : 0;
    let calls = 0;
    const warn = vi.fn(() => {
      if (++calls === throwAt) throw Error("log unavailable");
    });
    const f = await fixture({ watch: false, warn });
    allow(f.consent);
    expect(await serveServiceOp(f.supervisor, hostEnsure(), signal())).toMatchObject({ ok: true });
    const dir = join(f.deviceDir, "svc-host", KEY);
    const path = markerPath(dir);
    const first = new AbortController();
    const hosts = vi.spyOn(f.supervisor, "stopHosts");
    const id = publisher(f.supervisor)(dir, first.signal);
    const store = new Placements(f.deviceDir);
    const tree = { service: KEY, placementId: "p", treeId: "held" };
    store.reserve(tree);
    const dial = vi.spyOn(f.supervisor as unknown as { dial(): Promise<never> }, "dial");
    if (pending) dial.mockRejectedValueOnce(Error("dial failed"));
    const fail = () => {
      throw Error("simulated filesystem failure");
    };
    const unlink = vi.spyOn(fs, "rmSync").mockImplementationOnce(fail);
    const open = vi.spyOn(fs, "openSync").mockImplementationOnce(fail);
    const rename = vi.spyOn(fs, "renameSync");
    if (mode !== "rotate") rename.mockImplementationOnce(fail);
    try {
      first.abort();
      expect(rename).toHaveBeenCalled();
    } finally {
      unlink.mockRestore();
      open.mockRestore();
      rename.mockRestore();
    }
    if (mode === "rotate") {
      const replacement = readFileSync(path, "utf8");
      expect(replacement).toMatch(/^[a-f0-9-]{36}$/);
      expect(replacement).not.toBe(id);
      expect(store.read(KEY)?.pending).toEqual([tree.treeId]);
      expect(hosts).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(f.host.stopped).toBe(0);
      expect(f.supervisor.status(KEY).state).toBe("running");
    } else {
      expect(hosts).toHaveBeenCalledOnce();
      // A bare reservation carries no attempted write under the outgoing generation, so the
      // fallback cannot attribute it: no withdrawal, the debt stays pending (stop progress spec).
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/host service cleanup pending/i)),
      );
      expect(hosts).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenNthCalledWith(
        1,
        expect.stringMatching(/cannot invalidate.*dispatch/i),
      );
      expect(dial).not.toHaveBeenCalled();
      expect(f.host.stopped).toBe(0);
      expect(store.read(KEY)?.stopped).toEqual([]);
      expect(store.read(KEY)?.pending).toEqual([tree.treeId]);
      expect(f.supervisor.status(KEY).state).toBe("running");
      dial.mockRestore();
    }
  },
);

it("device stop progress admitted tree control", async () => {
  vi.spyOn(bootIdentity, "currentBootId").mockReturnValue(hostStop.machineId);
  const name = "local-agents.agents";
  const tree = { service: name, placementId: "p", treeId: "dispatch" } as const;
  const connection = new AbortController();
  const launchSignal = connection.signal;
  const launches: string[] = [];
  const receipts: (typeof tree)[] = [];
  const warnings: string[] = [];
  let sameSignal = false;
  let generation: string | undefined;
  let marker: string | undefined;
  let actualStops = 0;
  const hostLauncher: ServiceLauncher = {
    async launch(req) {
      sameSignal = req.launchSignal === launchSignal;
      const server = createServer((conn) => {
        const decoder = new ServiceMessageDecoder();
        let request: ReturnType<typeof parseServiceRequestEnvelope> = null;
        conn.on("error", () => conn.destroy());
        conn.on("data", (chunk: Buffer) => {
          for (const frame of decoder.push(chunk)) {
            if (request) {
              generation = request.dispatchGeneration;
              marker = readFileSync(markerPath(req.stateDir), "utf8");
              const a = request.admission;
              if (
                a?.action.kind !== "launch" ||
                a.service !== tree.service ||
                a.placementId !== tree.placementId ||
                a.treeId !== tree.treeId ||
                !generation ||
                generation !== marker ||
                text(frame) !== "launch-body"
              )
                return conn.destroy();
              launches.push(a.treeId);
              conn.end(encodeServiceMessage(bytes("accepted")));
              return;
            }
            request = parseServiceRequestEnvelope(frame);
            if (request) continue;
            const control = parseServiceControlEnvelope(frame);
            if (
              control?.kind !== "stopTree" ||
              control.service !== tree.service ||
              control.placementId !== tree.placementId ||
              control.treeId !== tree.treeId ||
              !launches.includes(control.treeId)
            )
              return conn.destroy();
            receipts.push(tree);
            conn.end(encodeServiceMessage(bytes(JSON.stringify(tree))));
            return;
          }
        });
      });
      server.listen(req.env[DEVICE_SERVICE_SOCKET_ENV]);
      await once(server, "listening");
      return {
        exited: once(server, "close").then(() => ({ code: null })),
        stop: async () => {
          actualStops++;
          server.close();
        },
        output: () => "",
      };
    },
  };
  const f = await fixture({ watch: false, hostLauncher, warn: (line) => warnings.push(line) });
  allow(f.consent);
  const store = new Placements(f.deviceDir);
  const withdraw = vi.spyOn(f.supervisor as unknown as { withdraw(): Promise<void> }, "withdraw");
  const ensure = hostEnsure();
  ensure.spec.name = name;
  const ensured = await serveServiceOp(f.supervisor, ensure, signal(), { launchSignal });
  const reply = await f.supervisor.request(name, bytes("launch-body"), {
    signal: signal(),
    timeoutMs: 5000,
    launchSignal,
    admission: {
      ...tree,
      initiator: "agent",
      agent: "claude",
      mode: "auto",
      modeDigest: "a".repeat(64),
      orgId: "org",
      accountId: "owner",
      deviceId: "device",
      conversationId: "conversation",
      taskId: "task",
      root: "~/project",
      cwd: "~/project/work",
      action: { kind: "launch", messageId: "m" },
    },
  });
  const pendingBefore = store.read(name)?.pending;
  const ack = await f.supervisor.control({ kind: "stopTree", ...tree }, signal());
  const after = store.read(name);
  const trace = {
    terminal: warnings.at(-1) ?? null,
    withdrawals: withdraw.mock.calls.length,
    actualStops,
    pendingBefore,
    pending: after?.pending,
    stopped: after?.stopped,
    sameSignal,
    launches,
    generation,
    marker,
    reply: text(reply),
    receipts,
    ack,
  };
  expect(ensured).toMatchObject({ ok: true });
  expect(sameSignal).toBe(true);
  expect(generation).toBeTruthy();
  expect(generation).toBe(marker);
  expect(launches).toEqual([tree.treeId]);
  expect(text(reply)).toBe("accepted");
  expect(pendingBefore).toEqual([tree.treeId]);
  expect(receipts).toEqual([tree]);
  expect(ack).toEqual(tree);
  expect(after?.pending).toEqual([]);
  expect(after?.stopped).toContain(tree.treeId);
  expect(trace.withdrawals).toBe(0);
  expect(actualStops).toBe(0);
  expect(warnings).toEqual([]);
});

it.each(["stop", "pending"])("device stop progress unattributed reservation (%s)", async (mode) => {
  vi.spyOn(bootIdentity, "currentBootId").mockReturnValue(hostStop.machineId);
  const terminal = deferred<string>();
  const warnings: string[] = [];
  const f = await fixture({
    watch: false,
    warn(line) {
      warnings.push(line);
      if (/^Host (services stopped|service cleanup pending) after dispatch/i.test(line))
        terminal.resolve(line);
    },
  });
  allow(f.consent);
  const ensured = await serveServiceOp(f.supervisor, hostEnsure(), signal());
  const dir = join(f.deviceDir, "svc-host", KEY);
  const first = new AbortController();
  const hosts = vi.spyOn(f.supervisor, "stopHosts");
  const withdraw = vi.spyOn(f.supervisor as unknown as { withdraw(): Promise<void> }, "withdraw");
  const id = publisher(f.supervisor)(dir, first.signal);
  const store = new Placements(f.deviceDir);
  const tree = { service: KEY, placementId: "p", treeId: "held" };
  store.reserve(tree);
  const pendingBefore = store.read(KEY)?.pending;
  // The pending variant would lose the tree exchange if withdrawal were entered.
  const dial = vi.spyOn(f.supervisor as unknown as { dial(): Promise<never> }, "dial");
  if (mode === "pending") dial.mockRejectedValueOnce(Error("dial failed"));
  const fail = () => {
    throw Error("simulated filesystem failure");
  };
  const unlink = vi.spyOn(fs, "rmSync").mockImplementationOnce(fail);
  const open = vi.spyOn(fs, "openSync").mockImplementationOnce(fail);
  const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(fail);
  let markerAttempts: number[];
  try {
    first.abort();
    const marker = markerPath(dir);
    const paths = {
      marker,
      rm: unlink.mock.calls.map(([path]) => path),
      open: open.mock.calls.map(([path]) => path),
      rename: rename.mock.calls.map(([from, to]) => ({ from, to })),
    };
    markerAttempts = [
      paths.rm.filter((path) => path === marker).length,
      paths.open.filter((path) => path === marker).length,
      paths.rename.filter(({ to }) => to === marker).length,
    ];
  } finally {
    unlink.mockRestore();
    open.mockRestore();
    rename.mockRestore();
  }
  const diagnostic = await terminal.promise;
  const after = store.read(KEY);
  const trace = {
    terminal: diagnostic,
    warnings,
    markerAttempts,
    originalMarkerRetained: readFileSync(markerPath(dir), "utf8") === id,
    fallbacks: hosts.mock.calls.length,
    withdrawals: withdraw.mock.calls.length,
    actualStops: f.host.stopped,
    pendingBefore,
    pending: after?.pending,
    stopped: after?.stopped,
  };
  const dials = dial.mock.calls.length;
  dial.mockRestore();
  expect(ensured).toMatchObject({ ok: true });
  expect(markerAttempts).toEqual([1, 1, 1]);
  expect(trace.originalMarkerRetained).toBe(true);
  expect(trace.fallbacks).toBe(1);
  expect(pendingBefore).toEqual([tree.treeId]);
  expect(withdraw).not.toHaveBeenCalled();
  expect(f.host.stopped).toBe(0);
  expect(after?.pending).toEqual(pendingBefore);
  expect(after?.stopped).toEqual([]);
  expect(dials).toBe(0);
  expect(diagnostic).toMatch(/host service cleanup pending/i);
});

const AGENTS = "local-agents.agents";
const agentsTree = (treeId: string) => ({ service: AGENTS, placementId: "p", treeId }) as const;
const launchAdmission = (treeId: string): ServiceAdmission => ({
  ...agentsTree(treeId),
  initiator: "agent",
  agent: "claude",
  mode: "auto",
  modeDigest: "a".repeat(64),
  orgId: "org",
  accountId: "owner",
  deviceId: "device",
  conversationId: "conversation",
  taskId: "task",
  root: "~/project",
  cwd: "~/project/work",
  action: { kind: "launch", messageId: "m" },
});

/**
 * An in-process daemon that decodes the first envelope and the body of each admitted launch,
 * checks its dispatch generation against the marker, and acknowledges exact tree stops (also
 * for a tree it never saw, as the real daemon records an unseen stop).
 */
function treeDaemon() {
  const launches: string[] = [];
  const generations: string[] = [];
  const receipts: string[] = [];
  const state = { stops: 0 };
  const launcher: ServiceLauncher = {
    async launch(req) {
      const server = createServer((conn) => {
        const decoder = new ServiceMessageDecoder();
        let request: ReturnType<typeof parseServiceRequestEnvelope> = null;
        conn.on("error", () => conn.destroy());
        conn.on("data", (chunk: Buffer) => {
          for (const frame of decoder.push(chunk)) {
            if (request) {
              const generation = request.dispatchGeneration;
              const a = request.admission;
              if (
                a?.action.kind !== "launch" ||
                a.service !== AGENTS ||
                a.placementId !== "p" ||
                !generation ||
                generation !== readFileSync(markerPath(req.stateDir), "utf8") ||
                text(frame) !== "launch-body"
              )
                return conn.destroy();
              launches.push(a.treeId);
              generations.push(generation);
              conn.end(encodeServiceMessage(bytes("accepted")));
              return;
            }
            request = parseServiceRequestEnvelope(frame);
            if (request) continue;
            const control = parseServiceControlEnvelope(frame);
            if (
              control?.kind !== "stopTree" ||
              control.service !== AGENTS ||
              control.placementId !== "p"
            )
              return conn.destroy();
            receipts.push(control.treeId);
            conn.end(encodeServiceMessage(bytes(JSON.stringify(agentsTree(control.treeId)))));
            return;
          }
        });
      });
      server.listen(req.env[DEVICE_SERVICE_SOCKET_ENV]);
      await once(server, "listening");
      return {
        exited: once(server, "close").then(() => ({ code: null })),
        stop: async () => {
          state.stops++;
          server.close();
        },
        output: () => "",
      };
    },
  };
  return { launcher, launches, generations, receipts, state };
}

/** A running agents host admitted through `connection`, with the fallback's terminal line. */
async function admittedHost(o: { verifyHostExit?: (service?: string) => boolean } = {}) {
  vi.spyOn(bootIdentity, "currentBootId").mockReturnValue(hostStop.machineId);
  const daemon = treeDaemon();
  const terminal = deferred<string>();
  const warnings: string[] = [];
  const f = await fixture({
    watch: false,
    hostLauncher: daemon.launcher,
    ...o,
    warn(line) {
      warnings.push(line);
      if (/^Host (services stopped|service cleanup pending) after dispatch/i.test(line))
        terminal.resolve(line);
    },
  });
  allow(f.consent);
  const connection = new AbortController();
  const ensure = hostEnsure();
  ensure.spec.name = AGENTS;
  expect(
    await serveServiceOp(f.supervisor, ensure, signal(), { launchSignal: connection.signal }),
  ).toMatchObject({ ok: true });
  const admit = async (treeId: string, launchSignal: AbortSignal) =>
    text(
      await f.supervisor.request(AGENTS, bytes("launch-body"), {
        signal: signal(),
        timeoutMs: 5000,
        launchSignal,
        admission: launchAdmission(treeId),
      }),
    );
  const internals = f.supervisor as unknown as {
    placements: Placements;
    withdraw(): Promise<void>;
  };
  const withdraw = vi.spyOn(internals, "withdraw");
  const attempts = (treeId: string) => internals.placements.attempts(agentsTree(treeId));
  return {
    f,
    daemon,
    connection,
    admit,
    attempts,
    withdraw,
    terminal: terminal.promise,
    warnings,
    dir: join(f.deviceDir, "svc-host", AGENTS),
    store: new Placements(f.deviceDir),
  };
}

/** Aborts a connection while every way to invalidate its dispatch marker fails once. */
function abortWithFailedInvalidation(ctl: AbortController) {
  const fail = () => {
    throw Error("simulated filesystem failure");
  };
  const mocks = [
    vi.spyOn(fs, "rmSync").mockImplementationOnce(fail),
    vi.spyOn(fs, "openSync").mockImplementationOnce(fail),
    vi.spyOn(fs, "renameSync").mockImplementationOnce(fail),
  ];
  try {
    ctl.abort();
  } finally {
    for (const mock of mocks) mock.mockRestore();
  }
}

it("device stop progress mixed attribution", async () => {
  const h = await admittedHost();
  expect(await h.admit("dispatched", h.connection.signal)).toBe("accepted");
  h.store.reserve(agentsTree("bare"));
  const marker = readFileSync(markerPath(h.dir), "utf8");
  abortWithFailedInvalidation(h.connection);
  expect(await h.terminal).toMatch(/host service cleanup pending/i);
  const after = h.store.read(AGENTS);
  expect(h.withdraw).not.toHaveBeenCalled();
  expect(h.daemon.state.stops).toBe(0);
  expect(h.daemon.receipts).toEqual([]);
  expect(after?.pending).toEqual(["dispatched", "bare"]);
  expect(after?.stopping).toEqual([]);
  expect(after?.stopped).toEqual([]);
  expect(readFileSync(markerPath(h.dir), "utf8")).toBe(marker);
  expect(h.f.supervisor.status(AGENTS).state).toBe("running");
});

it("device stop progress mixed attribution from a queued new connection", async () => {
  const h = await admittedHost();
  expect(await h.admit("old", h.connection.signal)).toBe("accepted");
  const [oldGeneration] = h.daemon.generations;
  // Hold the new connection's admission inside the name queue, after its reservation.
  const internals = h.f.supervisor as unknown as { dial(...args: unknown[]): Promise<unknown> };
  const realDial = internals.dial.bind(h.f.supervisor);
  const entered = deferred();
  const gate = deferred();
  vi.spyOn(internals, "dial").mockImplementationOnce(async (...args: unknown[]) => {
    entered.resolve();
    await gate.promise;
    return realDial(...args);
  });
  const next = new AbortController();
  const late = h.admit("new", next.signal);
  await entered.promise;
  expect(h.store.read(AGENTS)?.pending).toEqual(["old", "new"]);
  abortWithFailedInvalidation(h.connection);
  gate.resolve();
  expect(await late).toBe("accepted");
  expect(await h.terminal).toMatch(/host service cleanup pending/i);
  const [, newGeneration] = h.daemon.generations;
  expect(newGeneration).not.toBe(oldGeneration);
  expect(h.attempts("old")).toEqual([oldGeneration]);
  expect(h.attempts("new")).toEqual([newGeneration]);
  expect(h.withdraw).not.toHaveBeenCalled();
  expect(h.daemon.state.stops).toBe(0);
  expect(h.daemon.receipts).toEqual([]);
  expect(h.store.read(AGENTS)?.pending).toEqual(["old", "new"]);
  expect(h.store.read(AGENTS)?.stopped).toEqual([]);
  // The new connection keeps its marker and can still launch.
  expect(readFileSync(markerPath(h.dir), "utf8")).toBe(newGeneration);
  expect(await h.admit("after", next.signal)).toBe("accepted");
  expect(h.daemon.launches).toEqual(["old", "new", "after"]);
});

it("device stop progress repeated id new generation", async () => {
  const h = await admittedHost();
  const next = new AbortController();
  expect(await h.admit("repeat", h.connection.signal)).toBe("accepted");
  expect(await h.admit("repeat", h.connection.signal)).toBe("accepted");
  expect(await h.admit("repeat", next.signal)).toBe("accepted");
  const [first, again, replacement] = h.daemon.generations;
  expect(again).toBe(first);
  expect(replacement).not.toBe(first);
  expect(h.attempts("repeat")).toEqual([first, replacement]);
  abortWithFailedInvalidation(next);
  expect(await h.terminal).toMatch(/host service cleanup pending/i);
  expect(h.withdraw).not.toHaveBeenCalled();
  expect(h.daemon.state.stops).toBe(0);
  expect(h.daemon.receipts).toEqual([]);
  expect(h.store.read(AGENTS)?.pending).toEqual(["repeat"]);
  expect(h.store.read(AGENTS)?.stopped).toEqual([]);
});

it("device stop progress complete attribution", async () => {
  const h = await admittedHost();
  expect(await h.admit("owned", h.connection.signal)).toBe("accepted");
  expect(h.attempts("owned")).toEqual(h.daemon.generations);
  abortWithFailedInvalidation(h.connection);
  expect(await h.terminal).toMatch(/host services stopped/i);
  expect(h.withdraw).toHaveBeenCalledOnce();
  expect(h.daemon.launches).toEqual(["owned"]);
  expect(h.daemon.receipts).toEqual(["owned"]);
  expect(h.daemon.state.stops).toBe(1);
  expect(h.store.read(AGENTS)?.pending).toEqual([]);
  expect(h.store.read(AGENTS)?.stopped).toEqual(["owned"]);
});

it("device stop progress fallback scope", async () => {
  const verifyHostExit = vi.fn(() => true);
  const h = await admittedHost({ verifyHostExit });
  // A host the outgoing connection never dispatched to, and one left with nothing owed.
  for (const name of ["other.agents", "idle.agents"]) {
    const ensure = hostEnsure();
    ensure.spec.name = name;
    expect(await serveServiceOp(h.f.supervisor, ensure, signal())).toMatchObject({ ok: true });
  }
  expect(await h.admit("owned", h.connection.signal)).toBe("accepted");
  abortWithFailedInvalidation(h.connection);
  expect(await h.terminal).toMatch(/host services stopped/i);
  expect(h.withdraw).toHaveBeenCalledOnce();
  expect(h.daemon.state.stops).toBe(1);
  expect(h.store.read(AGENTS)?.stopped).toEqual(["owned"]);
  expect(h.f.supervisor.status(AGENTS).state).not.toBe("running");
  for (const name of ["other.agents", "idle.agents"])
    expect(h.f.supervisor.status(name).state).toBe("running");
  expect(verifyHostExit).not.toHaveBeenCalled();
});

it.each(["failure", "deadline"])(
  "fences 24 trees and bounds independent stop exchanges despite a %s",
  async (mode) => {
    const { supervisor, consent, deviceDir, host } = await fixture({ watch: false });
    allow(consent);
    await serveServiceOp(supervisor, hostEnsure(), signal());
    const store = new Placements(deviceDir);
    const trees = Array.from({ length: 24 }, (_, i) => ({
      service: KEY,
      placementId: "p",
      treeId: String(i),
    }));
    for (const tree of trees) store.reserve(tree);
    const ctl = new AbortController();
    const slow = deferred();
    const batch = deferred();
    const send = transport.sendTreeStop;
    const attempts: string[] = [];
    let fenced: string[] | undefined;
    const exchange = vi
      .spyOn(transport, "sendTreeStop")
      .mockImplementation(async (ctx, r, tree, s) => {
        fenced ??= store.read(KEY)?.stopping;
        attempts.push(tree.treeId);
        await batch.promise;
        if (tree.treeId === "0") await slow.promise;
        if (tree.treeId === "1") throw Error("lost reply");
        return send(ctx, r, tree, s);
      });
    const stop = () => supervisor.stopAll({ includeHost: true, signal: ctl.signal });
    const stopped = Promise.allSettled([stop(), stop()]);
    try {
      await vi.waitFor(() => expect(attempts.length).toBeGreaterThan(0));
      expect(attempts).toHaveLength(4);
      expect(fenced).toEqual(trees.map((t) => t.treeId));
      if (mode === "deadline") {
        const hash = (id: string) => createHash("sha256").update(id).digest("hex");
        const dir = join(deviceDir, "svc-host", KEY, ".cap-tree-stops", hash("p"));
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(join(dir, hash("23")), JSON.stringify(trees[23]), { mode: 0o600 });
        ctl.abort();
      }
      batch.resolve();
      if (mode === "failure") {
        await vi.waitFor(() => expect(store.read(KEY)?.pending).toEqual(["0", "1"]));
      }
      expect(host.stopped).toBe(0);
    } finally {
      batch.resolve();
      slow.resolve();
      await stopped;
      exchange.mockRestore();
    }
    expect((await stopped).some((r) => r.status === "rejected")).toBe(true);
    expect(host.stopped).toBe(1);
    expect(new Set(attempts).size).toBe(attempts.length);
    if (mode === "deadline") {
      expect(attempts).not.toContain("23");
      expect(store.read(KEY)?.stopped).toEqual(["23"]);
    }
    const owed = mode === "deadline" ? trees.slice(0, 23) : trees.slice(1, 2);
    expect(store.read(KEY)?.pending).toEqual(owed.map((t) => t.treeId));
    for (const tree of owed) store.settled(tree);
  },
);
