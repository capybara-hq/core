import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, type Writable } from "node:stream";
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
import { CONSENT_FILE, ConsentStore, validHostPath } from "../src/consent/consent-store.js";
import type { Dialog, DialogAnswer, DialogChild, DialogSpawn } from "../src/consent/dialog.js";
import { HeadlessDialog, pickDialog } from "../src/consent/dialog.js";
import { PromptsQueue } from "../src/consent/prompts-queue.js";
import type { DialogQuestion } from "../src/consent/texts.js";
import { deviceSandboxHome, osRoots } from "../src/exec/shared.js";
import { fixedRules } from "../src/rules/fixed.js";
import { effectiveWriteRoots } from "../src/rules/write-roots.js";
import { HOST_CONSENT_REASONS, HostConsent } from "../src/services/host-consent.js";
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
import {
  HOST_SERVICE_START_TIMEOUT_MS,
  type ServiceLauncher,
  ServiceSupervisor,
  serviceInstallRoot,
  serviceRoot,
} from "../src/services/supervisor.js";
import { writeCredential } from "../src/state.js";
import { signedHostStarts } from "./helpers/no-widening.js";
import { bytes, echoLauncher, text } from "./service-fixture.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
});
const signal = () => AbortSignal.timeout(10_000);
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const KEY = "ext.agents";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(
  o: {
    hostLauncher?: ServiceLauncher;
    root?: string;
    pollMs?: number;
    watch?: boolean;
    /** Another connection's directory to read the consent from. */
    consentDir?: string;
    installCache?: InstallCache;
    /** The answers the fake dialog gives, in order (then Not now). */
    answers?: DialogAnswer[];
    /** Another dialog (default: the fake one answering {@link answers}). */
    dialog?: ((queue: PromptsQueue) => Dialog) | null;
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
  const queue = new PromptsQueue(o.consentDir ?? connDir);
  // the fake dialog records what it is asked and answers from the list
  const asked: DialogQuestion[] = [];
  const answers = o.answers ?? [];
  const dialog: Dialog = o.dialog?.(queue) ?? {
    ask: async (q) => {
      asked.push(q);
      return { answer: answers.shift() ?? "not-now" };
    },
  };
  const supervisor = new ServiceSupervisor({
    deviceDir,
    workspace,
    launcher: () => sandboxed.launcher,
    hostLauncher: () => o.hostLauncher ?? host.launcher,
    hostConsent: new HostConsent(consent, {
      dialog: () => (o.dialog === null ? undefined : dialog),
      queue,
      ...(o.now && { now: o.now }),
    }),
    // every start treated as signed: the signature gate has its own tests (host-verify.test.ts)
    hostSignatures: signedHostStarts(),
    ...(o.installCache && { installCache: o.installCache }),
    ...(o.pollMs !== undefined && { hostConsentPollMs: o.pollMs }),
    ...(o.watch !== undefined && { hostConsentWatch: o.watch }),
    socketAliasRoot: join(root, "a"),
    ...(o.eventResendMs !== undefined && { eventResendMs: o.eventResendMs }),
    ...(o.beforeLaunch && { beforeLaunch: o.beforeLaunch }),
  });
  cleanups.push(() => supervisor.stopAll({ includeHost: true, signal: signal() }));
  return { root, deviceDir, connDir, supervisor, sandboxed, host, consent, queue, asked, answers };
}

/** The owner turns host services on and approves `f` of the service (as a dialog's Allow does). */
function allow(consent: ConsentStore, f: Record<string, string> = files()) {
  consent.set("hostServices", "on");
  consent.allowService(KEY, digestOf(f), Object.keys(f)[0] as string);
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
  // the owner answered Not now in the dialog
  expect(refused).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", key: KEY, digest, reason: "not-now" },
  });
  // nothing started, nothing written
  expect(host.calls).toHaveLength(0);
  await expect(stat(join(deviceDir, "svc-files", KEY, "main.js"))).rejects.toThrow();
  expect(await serveServiceOp(supervisor, { op: "service.consent", name: KEY }, signal())).toEqual({
    ok: true,
    result: { allowed: false },
  });

  allow(consent);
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

it("digest change asks with updated", async () => {
  const { supervisor, host, consent, asked } = await fixture();
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  const v2 = files("// agents v2");
  const refused = await serveServiceOp(supervisor, hostEnsure(v2), signal());
  expect(refused).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", key: KEY, digest: digestOf(v2), reason: "not-now" },
  });
  // asked once, for this service only, worded as an update of the new files
  expect(asked).toEqual([
    {
      kind: "service",
      updated: true,
      service: expect.objectContaining({
        id: KEY,
        plugin: "ext",
        name: "agents",
        digest: digestOf(v2),
      }),
    },
  ]);
  // the allowed version keeps running until the new one is allowed
  expect(host.stopped).toBe(0);
  expect(supervisor.status(KEY)).toMatchObject({
    state: "running",
    filesDigest: digestOf(files()),
  });
  allow(consent, v2);
  expect(await serveServiceOp(supervisor, hostEnsure(v2), signal())).toMatchObject({
    ok: true,
    result: { state: "running", filesDigest: digestOf(v2) },
  });
  expect(host.calls).toHaveLength(2);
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
      spec: noFiles,
      filesDigest: digestOf(files()),
    },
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
  expect(consent.revokeService(KEY)).toBe(true);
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
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.revokeService(KEY);
  await expect(
    supervisor.request(KEY, bytes("x"), { timeoutMs: 5000, signal: signal() }),
  ).rejects.toThrow(/ext\.agents is not allowed on this machine/);
  expect(supervisor.status(KEY).state).toBe("stopped");
});

it("turning host services off stops host services and asks again on the next start", async () => {
  const { supervisor, host, consent, asked } = await fixture({ watch: false });
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(supervisor.status(KEY).state).toBe("running");
  consent.set("hostServices", "off");
  // the owner reconcile (the program's periodic policy check) stops it
  await supervisor.reconcile(signal());
  expect(supervisor.status(KEY).state).toBe("stopped");
  expect(host.stopped).toBe(1);
  // the approval stands, but a start while off asks the combined question first
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", reason: "not-now" },
  });
  expect(asked.map((q) => q.kind)).toEqual(["host-services"]);
  expect(host.calls).toHaveLength(1);
  consent.set("hostServices", "on");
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
  consent.set("hostServices", "never");
  // a request in the moment before the watch stops it never reaches the process
  await expect(
    supervisor.request(KEY, bytes("x"), { timeoutMs: 5000, signal: signal() }),
  ).rejects.toThrow(/not to be asked again/);
  expect(supervisor.status(KEY).state).toBe("stopped");
  // and the watch stops one with no request at all
  consent.set("hostServices", "on");
  await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(supervisor.status(KEY).state).toBe("running");
  consent.set("hostServices", "off");
  await vi.waitFor(() => expect(supervisor.status(KEY).state).toBe("stopped"), {
    timeout: 5000,
  });
  expect(host.stopped).toBe(2);
});

it("never state refuses without a dialog", async () => {
  const { supervisor, host, consent, asked } = await fixture({ answers: ["allow"] });
  allow(consent);
  consent.set("hostServices", "never");
  const res = await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(res).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", key: KEY, reason: "never" },
  });
  expect((res as { error: { message: string } }).error.message).toContain(
    "capybara-device services enable",
  );
  expect(asked).toEqual([]);
  expect(host.calls).toHaveLength(0);
});

it("off shows the combined dialog once and Allow sets on plus the service", async () => {
  const { supervisor, host, consent, asked } = await fixture({ answers: ["allow"] });
  expect(consent.read()).toMatchObject({ hostServices: "off", services: [] });
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: true,
    result: { state: "running", filesDigest: digestOf(files()) },
  });
  expect(asked).toEqual([
    {
      kind: "host-services",
      service: {
        id: KEY,
        plugin: "ext",
        name: "agents",
        program: expect.stringMatching(/svc-files\/ext\.agents\/main\.js$/),
        entry: "main.js",
        digest: digestOf(files()),
      },
    },
  ]);
  expect(consent.read()).toMatchObject({
    hostServices: "on",
    services: [{ id: KEY, digest: digestOf(files()) }],
  });
  // a later start of the same files asks nothing
  await supervisor.stop(KEY, signal());
  await serveServiceOp(supervisor, hostEnsure(), signal());
  expect(asked).toHaveLength(1);
  expect(host.calls).toHaveLength(2);
});

it("Don't ask again sets never; concurrent requests share one dialog", async () => {
  const { supervisor, consent, asked } = await fixture({ answers: ["never"] });
  const [a, b] = await Promise.all([
    serveServiceOp(supervisor, hostEnsure(), signal()),
    serveServiceOp(
      supervisor,
      { ...hostEnsure(), spec: { ...hostEnsure().spec, name: "ext.other" } },
      signal(),
    ),
  ]);
  expect(a).toMatchObject({ ok: false, error: { reason: "never" } });
  expect(b).toMatchObject({ ok: false, error: { reason: "never" } });
  expect(asked).toHaveLength(1);
  expect(consent.read().hostServices).toBe("never");
});

it.each(["not-now", "allow"] as const)(
  "concurrent ensures share the open dialog's %s answer, within each request's deadline",
  async (answer) => {
    const opened = deferred<EventEmitter>();
    const stdout = new PassThrough();
    const spawn: DialogSpawn = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), { stdout, kill: () => true });
      opened.resolve(child);
      return child;
    });
    const { supervisor, host, consent } = await fixture({
      dialog: (queue) => pickDialog({ queue, platform: "darwin", lang: "en", spawn }),
    });
    allow(consent);
    const request = hostEnsure(files("// updated"));
    const first = serveServiceOp(supervisor, request, signal());
    const child = await opened.promise;
    const waiting = serveServiceOp(supervisor, request, signal());
    const expired = await serveServiceOp(supervisor, request, AbortSignal.timeout(500), {
      deadlineMs: 250,
    });
    stdout.write(answer === "allow" ? "Allow\n" : "Not now\n");
    child.emit("exit", 0);
    const results = await Promise.all([first, waiting]);

    expect(expired).toMatchObject({
      ok: false,
      error: { kind: "consent_needed", reason: "pending" },
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    if (answer === "allow") {
      expect(results).toMatchObject([{ ok: true }, { ok: true }]);
      expect(host.calls).toHaveLength(1);
    } else {
      expect(results[0]).toMatchObject({ ok: false, error: { reason: "not-now" } });
      expect(results[1]).toEqual(results[0]);
      expect(host.calls).toHaveLength(0);
    }
  },
);

it("a queued update does not delay a refusal from the open dialog", async () => {
  const first = deferred<DialogAnswer>();
  const firstOpened = deferred();
  const update = deferred<DialogAnswer>();
  const ask = vi
    .fn<Dialog["ask"]>()
    .mockImplementationOnce(async () => {
      firstOpened.resolve();
      return { answer: await first.promise };
    })
    .mockImplementationOnce(async () => ({ answer: await update.promise }));
  const { supervisor } = await fixture({ dialog: () => ({ ask }) });
  const original = serveServiceOp(supervisor, hostEnsure(), signal());
  await firstOpened.promise;
  const updated = serveServiceOp(supervisor, hostEnsure(files("// queued update")), signal());
  const joined = serveServiceOp(supervisor, hostEnsure(), AbortSignal.timeout(500));
  let fresh: ReturnType<typeof serveServiceOp>;
  try {
    first.resolve("not-now");
    expect(await joined).toEqual(await original);
    expect(await original).toMatchObject({ ok: false, error: { reason: "not-now" } });
    fresh = serveServiceOp(supervisor, hostEnsure(), signal());
  } finally {
    update.resolve("not-now");
    await updated;
  }
  expect(await fresh).toMatchObject({ ok: false, error: { reason: "declined" } });
  expect(ask).toHaveBeenCalledTimes(2);
});

it("reports pending while a different service is showing the combined consent dialog", async () => {
  const opened = deferred<DialogQuestion>();
  const answer = deferred();
  const ask = vi.fn<Dialog["ask"]>(async (question) => {
    opened.resolve(question);
    await answer.promise;
    return { answer: "not-now" };
  });
  const { supervisor } = await fixture({ dialog: () => ({ ask }) });
  const first = serveServiceOp(supervisor, hostEnsure(), signal());
  const named = hostEnsure();
  const other = { ...named, spec: { ...named.spec, name: "ext.other" } };
  try {
    expect(await opened.promise).toMatchObject({ kind: "host-services" });
    expect(await serveServiceOp(supervisor, other, signal(), { deadlineMs: 250 })).toMatchObject({
      ok: false,
      error: { reason: "pending", key: "ext.other" },
    });
  } finally {
    answer.resolve();
    await first;
  }
  await supervisor.stop("ext.other", signal());
  expect(ask).toHaveBeenCalledTimes(1);
});

it.each(["allow", "not-now"] as const)(
  "a different entry of the same files has its own dialog after %s",
  async (answer) => {
    const { supervisor, asked, host } = await fixture({ answers: [answer, "not-now"] });
    const first = hostEnsure({ "main.js": "// main", "other.js": "// other" });
    const other = { ...first, spec: { ...first.spec, entry: "other.js" } };
    const results = await Promise.all([
      serveServiceOp(supervisor, first, signal()),
      serveServiceOp(supervisor, other, signal()),
    ]);
    expect(results).toMatchObject([
      answer === "allow" ? { ok: true } : { error: { reason: "not-now" } },
      { error: { reason: "not-now" } },
    ]);
    expect(asked).toMatchObject([
      { service: { entry: "main.js" } },
      { service: { entry: "other.js" } },
    ]);
    expect(host.calls).toHaveLength(answer === "allow" ? 1 : 0);
  },
);

it.each(["changed", "revoked"] as const)(
  "a joiner checks consent again after the first launch is refused as %s",
  async (reason) => {
    const { supervisor, consent, host, asked } = await fixture({
      answers: ["allow"],
      watch: false,
    });
    allow(consent);
    vi.spyOn(consent, "holds").mockImplementationOnce(() => {
      if (reason === "changed") allow(consent, files("// different files"));
      else consent.revokeService(KEY);
      return false;
    });
    const results = await Promise.all([
      serveServiceOp(supervisor, hostEnsure(), signal()),
      serveServiceOp(supervisor, hostEnsure(), signal()),
    ]);
    expect(results).toMatchObject([
      { error: { reason } },
      { ok: true, result: { state: "running" } },
    ]);
    expect(asked).toHaveLength(1);
    expect(host.calls).toHaveLength(1);
  },
);

it("a device with no dialog does not report or remember Not now", async () => {
  const { supervisor, host } = await fixture({ dialog: null });
  for (let attempt = 0; attempt < 2; attempt++)
    expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
      error: { reason: "timeout" },
    });
  expect(host.calls).toHaveLength(0);
});

it("a late Allow saves consent without launching on an expired request", async () => {
  const opened = deferred();
  const allowLate = deferred();
  const ask = vi.fn(async () => {
    opened.resolve();
    await allowLate.promise;
    return { answer: "allow" as const };
  });
  const { supervisor, host } = await fixture({ dialog: () => ({ ask }) });
  const request = serveServiceOp(supervisor, hostEnsure(), signal(), { deadlineMs: 250 });
  await opened.promise;
  try {
    expect(await request).toMatchObject({ ok: false, error: { reason: "pending" } });
  } finally {
    allowLate.resolve();
  }
  await supervisor.stop(KEY, signal());
  expect(host.calls).toHaveLength(0);
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({ ok: true });
  expect(ask).toHaveBeenCalledTimes(1);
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
  const replacement = serveServiceOp(supervisor, hostEnsure(updated), deadline.signal);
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

it("a host entry with control or format characters is refused before any dialog", async () => {
  const { supervisor, asked, host } = await fixture({ answers: ["allow"] });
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
          spec: { name: KEY, entry, args: [] },
          filesDigest: digestOf(files()),
        },
        signal(),
      ),
    ).toMatchObject({ ok: false, error: { kind: "invalid" } });
  }
  expect(asked).toEqual([]);
  expect(host.calls).toHaveLength(0);
});

it("a digest-only start without stored files answers files_needed before asking", async () => {
  const { supervisor, asked, consent } = await fixture({ answers: ["allow"] });
  const digestOnly = (digest: string) => ({
    op: "service.ensure",
    rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
    host: true,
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
  consent.set("hostServices", "off");
  expect(
    await serveServiceOp(supervisor, digestOnly(`sha256:${"9".repeat(64)}`), signal()),
  ).toMatchObject({ ok: false, error: { kind: "files_needed" } });
  expect(asked).toEqual([]);
});

it("Not now is remembered for the same question for five minutes", async () => {
  let now = 1_000_000;
  const { supervisor, asked } = await fixture({ now: () => now });
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", reason: "not-now" },
  });
  // the same service with the same files: no fresh dialog
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    error: { kind: "consent_needed", reason: "declined" },
  });
  expect(asked).toHaveLength(1);
  // other files are another question: asked (the plugin's dialog budget bounds how often)
  expect(await serveServiceOp(supervisor, hostEnsure(files("// v2")), signal())).toMatchObject({
    error: { reason: "not-now" },
  });
  expect(asked).toHaveLength(2);
  // five minutes later the owner is asked again
  now += 5 * 60_000;
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    error: { reason: "not-now" },
  });
  expect(asked).toHaveLength(3);
});

it("a plugin gets at most three dialogs per ten minutes", async () => {
  let now = 1_000_000;
  const { supervisor, asked } = await fixture({ now: () => now });
  const named = (name: string) => ({ ...hostEnsure(), spec: { ...hostEnsure().spec, name } });
  for (const name of ["ext.a", "ext.b"])
    expect(await serveServiceOp(supervisor, named(name), signal())).toMatchObject({
      error: { reason: "not-now" },
    });
  const concurrent = await Promise.all([
    serveServiceOp(supervisor, named("ext.c"), signal()),
    serveServiceOp(supervisor, named("ext.c"), signal()),
  ]);
  expect(concurrent).toMatchObject([
    { error: { reason: "not-now" } },
    { error: { reason: "not-now" } },
  ]);
  // a fourth distinct service of the same plugin: refused without a dialog
  expect(await serveServiceOp(supervisor, named("ext.d"), signal())).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", key: "ext.d", reason: "rate_limited" },
  });
  expect(asked).toHaveLength(3);
  // another plugin is asked; ten minutes later this one is too
  await serveServiceOp(supervisor, named("other.a"), signal());
  expect(asked).toHaveLength(4);
  now += 10 * 60_000;
  await serveServiceOp(supervisor, named("ext.d"), signal());
  expect(asked).toHaveLength(5);
});

it("the machine shows at most five dialogs per ten minutes across plugins: rate_limited", async () => {
  let now = 1_000_000;
  const { supervisor, asked } = await fixture({ now: () => now });
  const named = (name: string) => ({ ...hostEnsure(), spec: { ...hostEnsure().spec, name } });
  // five plugins named by the deployment, one service each: five dialogs
  for (const plugin of ["p1", "p2", "p3", "p4", "p5"])
    expect(await serveServiceOp(supervisor, named(`${plugin}.svc`), signal())).toMatchObject({
      error: { reason: "not-now" },
    });
  // a sixth plugin: no dialog, refused rate_limited (not declined)
  expect(await serveServiceOp(supervisor, named("p6.svc"), signal())).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", key: "p6.svc", reason: "rate_limited" },
  });
  expect(asked).toHaveLength(5);
  now += 10 * 60_000;
  await serveServiceOp(supervisor, named("p6.svc"), signal());
  expect(asked).toHaveLength(6);
});

it("consent_needed reasons are the full enum", () => {
  expect([...HOST_CONSENT_REASONS]).toEqual([
    "never",
    "not-now",
    "timeout",
    "pending",
    "declined",
    "changed",
    "revoked",
    "full",
    "rate_limited",
  ]);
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
  const { supervisor, consent, asked } = await fixture();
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
        spec: { name: KEY, entry: ".files-digest", args: [] },
        filesDigest: digestOf(files()),
      },
      signal(),
    ),
  ).toMatchObject({
    ok: false,
    error: { kind: "invalid", message: expect.stringContaining("not one of its stored files") },
  });
  expect(asked).toEqual([]);
});

it("a digest-only start refuses an entry that is not among the stored files", async () => {
  const { supervisor, consent, asked, host } = await fixture();
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  await supervisor.stop(KEY, signal());
  const digestOnly = (entry: string) => ({
    op: "service.ensure",
    rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
    host: true,
    spec: { name: KEY, entry, args: [] },
    filesDigest: digestOf(files()),
  });
  expect(await serveServiceOp(supervisor, digestOnly("missing.js"), signal())).toMatchObject({
    ok: false,
    error: { kind: "invalid", message: expect.stringContaining("not one of its stored files") },
  });
  expect(asked).toEqual([]);
  expect(await serveServiceOp(supervisor, digestOnly("main.js"), signal())).toMatchObject({
    ok: true,
    result: { state: "running" },
  });
  expect(host.calls).toHaveLength(2);
});

it("host paths keep to letters, digits and . _ - / @ +, at most 200", async () => {
  const { supervisor, asked } = await fixture({ answers: ["allow"] });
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
  expect(asked).toEqual([]);
  expect(
    await serveServiceOp(supervisor, hostEnsure({ "lib/@scope/a+b_c-1.js": "// x" }), signal()),
  ).toMatchObject({ ok: true, result: { state: "running" } });
});

it("a different entry with the same digest asks again", async () => {
  const { supervisor, asked, consent, host } = await fixture();
  const both = { "main.js": "// main", "other.js": "// other" };
  allow(consent, both);
  const other = hostEnsure(both);
  const res = await serveServiceOp(
    supervisor,
    { ...other, spec: { ...other.spec, entry: "other.js" } },
    signal(),
  );
  expect(res).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", digest: digestOf(both) },
  });
  expect(asked).toMatchObject([
    { kind: "service", updated: true, service: { entry: "other.js", digest: digestOf(both) } },
  ]);
  expect(host.calls).toHaveLength(0);
});

it("the combined Allow past the approval limit changes nothing", async () => {
  const { connDir, supervisor, consent } = await fixture({ answers: ["allow"] });
  const at = new Date().toISOString();
  const services = Array.from({ length: 256 }, (_, i) => ({
    id: `ext.s${i}`,
    digest: digestOf(files()),
    entry: "main.js",
    allowedAt: at,
  }));
  await writeFile(
    join(connDir, CONSENT_FILE),
    JSON.stringify({
      version: 1,
      epoch: "e1",
      textDigest: `sha256:${"0".repeat(64)}`,
      consentedAt: at,
      outsideSandbox: "off",
      hostServices: "off",
      services,
      revision: 7,
    }),
    { mode: 0o600 },
  );
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", reason: "full" },
  });
  expect(consent.read()).toMatchObject({ hostServices: "off", revision: 7 });
});

it("prompts allow admits exactly the queued digest", async () => {
  const { connDir, supervisor, host, queue } = await fixture({
    dialog: (q) => new HeadlessDialog(q),
  });
  const refused = await serveServiceOp(supervisor, hostEnsure(), signal());
  const prompt = (refused as { error: { prompt?: string } }).error.prompt as string;
  expect(refused).toMatchObject({
    ok: false,
    error: {
      kind: "consent_needed",
      reason: "timeout",
      prompt: expect.stringMatching(/^[0-9a-f]{8}$/),
    },
  });
  expect((refused as { error: { message: string } }).error.message).toContain(
    `capybara-device prompts allow ${prompt}`,
  );
  // the same question asked again keeps its prompt
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    error: { prompt },
  });
  expect(queue.list()).toHaveLength(1);
  expect(await serveServiceOp(supervisor, { op: "service.consent", name: KEY }, signal())).toEqual({
    ok: true,
    result: { allowed: false, pendingDigest: digestOf(files()) },
  });
  // the owner answers on the machine
  const lines: string[] = [];
  const { promptsCommand } = await import("../src/commands/prompts.js");
  expect(
    await promptsCommand(
      { command: "prompts", action: "allow", id: prompt, yes: true },
      { stateDir: connDir, out: (l) => lines.push(l), err: (l) => lines.push(l) },
    ),
  ).toBe(0);
  expect(queue.list()).toEqual([]);
  expect(new ConsentStore(connDir).read()).toMatchObject({
    hostServices: "on",
    services: [{ id: KEY, digest: digestOf(files()) }],
  });
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: true,
    result: { state: "running" },
  });
  // other files are not admitted by it: they queue a new question
  await supervisor.stop(KEY, signal());
  const v2 = files("// agents v2");
  expect(await serveServiceOp(supervisor, hostEnsure(v2), signal())).toMatchObject({
    ok: false,
    error: { reason: "timeout" },
  });
  expect(queue.list()).toMatchObject([
    { kind: "service", updated: true, service: { id: KEY, digest: digestOf(v2) } },
  ]);
  expect(host.calls).toHaveLength(1);
});

it("a macOS dialog nobody answered queues the question for prompts allow over ssh", async () => {
  // osascript gave up: the dialog was shown, and nobody answered it
  const shown: string[][] = [];
  const gaveUp: DialogSpawn = (_command, args) => {
    shown.push(args);
    const child = new EventEmitter() as EventEmitter & DialogChild;
    const stdout = new PassThrough();
    Object.assign(child, { stdout, kill: () => true });
    setImmediate(() => {
      stdout.write("capybara:gave-up\n");
      setImmediate(() => child.emit("exit", 0));
    });
    return child;
  };
  const { connDir, supervisor, host, queue } = await fixture({
    dialog: (q) => pickDialog({ queue: q, platform: "darwin", lang: "en", spawn: gaveUp }),
  });
  const refused = await serveServiceOp(supervisor, hostEnsure(), signal());
  const prompt = (refused as { error: { prompt?: string } }).error.prompt as string;
  expect(refused).toMatchObject({
    ok: false,
    error: {
      kind: "consent_needed",
      reason: "timeout",
      prompt: expect.stringMatching(/^[0-9a-f]{8}$/),
    },
  });
  expect(shown).toHaveLength(1);
  expect(queue.list()).toMatchObject([{ id: prompt, kind: "host-services", service: { id: KEY } }]);
  // while it waits, a start is refused naming it, without another dialog
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    error: { reason: "declined", prompt },
  });
  expect(shown).toHaveLength(1);
  // the owner answers over ssh
  const { promptsCommand } = await import("../src/commands/prompts.js");
  expect(
    await promptsCommand(
      { command: "prompts", action: "allow", id: prompt, yes: true },
      { stateDir: connDir, out: () => {}, err: () => {} },
    ),
  ).toBe(0);
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: true,
    result: { state: "running" },
  });
  expect(host.calls).toHaveLength(1);
  expect(shown).toHaveLength(1);
});

it("a refusal naming a prompt stands only for the files that prompt names", async () => {
  const { supervisor, queue } = await fixture({ dialog: (q) => new HeadlessDialog(q) });
  const v1 = await serveServiceOp(supervisor, hostEnsure(), signal());
  const p1 = (v1 as { error: { prompt?: string } }).error.prompt as string;
  expect(v1).toMatchObject({ error: { reason: "timeout", prompt: p1 } });
  // other files: never refused naming the prompt for the first ones; asked, and queued instead
  const v2files = files("// v2");
  const v2 = await serveServiceOp(supervisor, hostEnsure(v2files), signal());
  const p2 = (v2 as { error: { prompt?: string } }).error.prompt as string;
  expect(v2).toMatchObject({ error: { reason: "timeout", digest: digestOf(v2files) } });
  expect(p2).not.toBe(p1);
  expect(queue.list()).toMatchObject([{ id: p2, service: { digest: digestOf(v2files) } }]);
  // the same files again: refused naming their own prompt
  expect(await serveServiceOp(supervisor, hostEnsure(v2files), signal())).toMatchObject({
    error: { reason: "declined", prompt: p2, digest: digestOf(v2files) },
  });
});

it("Don't ask again drops every queued host-service question", async () => {
  const { supervisor, queue, consent } = await fixture({ answers: ["never"] });
  const other = {
    id: "ext.other",
    plugin: "ext",
    name: "other",
    program: "/d/svc-files/ext.other/main.js",
    entry: "main.js",
    digest: `sha256:${"3".repeat(64)}`,
  };
  queue.enqueue({ kind: "host-services", service: other });
  const outside = queue.enqueue({ kind: "outside-sandbox" });
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    error: { reason: "never" },
  });
  expect(consent.readFile().hostServices).toBe("never");
  expect(queue.list().map((p) => p.id)).toEqual([outside]);
});

it("consent survives a supervisor restart", async () => {
  const first = await fixture();
  allow(first.consent);
  await first.supervisor.stopAll({ includeHost: true, signal: signal() });
  const file = JSON.parse(await readFile(join(first.connDir, CONSENT_FILE), "utf8"));
  expect(file).toMatchObject({
    version: 1,
    hostServices: "on",
    services: [{ id: KEY, digest: digestOf(files()) }],
    revision: 2,
  });
  expect((await stat(join(first.connDir, CONSENT_FILE))).mode & 0o777).toBe(0o600);
  const second = await fixture({ root: first.root });
  expect(await serveServiceOp(second.supervisor, hostEnsure(), signal())).toMatchObject({
    ok: true,
    result: { state: "running" },
  });
});

it("a consent file other users can write allows nothing", async () => {
  const { connDir, supervisor, consent } = await fixture();
  allow(consent);
  const { chmod } = await import("node:fs/promises");
  await chmod(join(connDir, CONSENT_FILE), 0o666);
  expect(consent.holds(KEY, digestOf(files()), "main.js")).toBe(false);
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: false,
    error: { kind: "denied" },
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
  consent.revokeService(KEY);
  await supervisor.exited(KEY);
  expect(supervisor.status(KEY).state).toBe("stopped");
  expect(host.stopped).toBe(1);
});

it("the consent file's change notification alone stops a revoked host service", async () => {
  // a poll that never comes during the test: the directory watch decides
  const { supervisor, host, consent } = await fixture({ pollMs: 3_600_000 });
  allow(consent);
  await serveServiceOp(supervisor, hostEnsure(), signal());
  consent.revokeService(KEY);
  await supervisor.exited(KEY);
  expect(host.stopped).toBe(1);
});

async function machineWithConnections(ids: string[]) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cap-cfg-")));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const dirs: Record<string, string> = {};
  for (const id of ids) {
    const d = connectionDir(join(home, ".capybara", "device"), id);
    await mkdir(d, { recursive: true, mode: 0o700 });
    writeCredential(d, {
      url: `https://${id}.test`,
      connectUrl: `wss://${id}.test/device/connect`,
      credential: `cap_dev_${id}`,
      orgId: "org-1",
      deviceId: id,
      dir: join(home, "work", id),
      protocol: 9,
      reconnectGraceSeconds: 90,
      maxFrameBytes: 16_777_216,
    });
    dirs[id] = d;
  }
  const lines: string[] = [];
  const errors: string[] = [];
  const cli = (argv: string[], o: { tty?: boolean; answer?: string } = {}) =>
    runCli(argv, {
      env: {},
      home,
      platform: "darwin",
      out: (l) => lines.push(l),
      err: (l) => errors.push(l),
      stdinIsTTY: o.tty ?? false,
      ...(o.answer !== undefined && { ask: async () => o.answer as string }),
    });
  return { dirs, cli, lines, errors };
}

it("services list, enable, revoke and revoke --all change the consent", async () => {
  const { dirs, cli, lines } = await machineWithConnections(["dev-a"]);
  const store = new ConsentStore(dirs["dev-a"] as string);
  const digest = digestOf(files());
  expect(await cli(["services", "list"])).toBe(0);
  expect(lines.join("\n")).toContain("Host services: off");
  expect(lines.join("\n")).toContain("Approved services: none");
  expect(await cli(["services", "enable"])).toBe(0);
  expect(store.read().hostServices).toBe("on");
  store.allowService(KEY, digest, "main.js");
  store.allowService("ext.other", digest, "main.js");
  lines.length = 0;
  expect(await cli(["services", "list"])).toBe(0);
  expect(lines.join("\n")).toContain("Host services: on");
  expect(lines.join("\n")).toContain(`${KEY}  ${digest}`);
  expect(await cli(["services", "revoke", KEY])).toBe(0);
  expect(store.holds(KEY, digest, "main.js")).toBe(false);
  expect(store.holds("ext.other", digest, "main.js")).toBe(true);
  expect(await cli(["services", "revoke", "--all"])).toBe(0);
  expect(store.read()).toMatchObject({ hostServices: "off", services: [] });
});

it("consent for one connection does not allow another", async () => {
  const { dirs, cli } = await machineWithConnections(["dev-a", "dev-b"]);
  const a = new ConsentStore(dirs["dev-a"] as string);
  const b = new ConsentStore(dirs["dev-b"] as string);
  const digest = digestOf(files());
  // with two connections the command needs one named, like every per-connection command
  expect(await cli(["services", "enable"])).toBe(1);
  expect(await cli(["services", "enable", "-c", "dev-a"])).toBe(0);
  a.allowService(KEY, digest, "main.js");
  expect(a.holds(KEY, digest, "main.js")).toBe(true);
  expect(b.holds(KEY, digest, "main.js")).toBe(false);
  // dev-b's program, reading its own consent, still refuses the start
  const { supervisor } = await fixture({ consentDir: dirs["dev-b"] as string });
  expect(await serveServiceOp(supervisor, hostEnsure(), signal())).toMatchObject({
    ok: false,
    error: { kind: "consent_needed", key: KEY, digest },
  });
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

it("a ps failure does not block start, but keeps host services off", async () => {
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
