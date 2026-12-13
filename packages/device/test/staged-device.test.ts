import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEVICE_SERVICE_SOCKET_ENV,
  deviceServiceFilesDigest,
  FileSystemGoneError,
  keyFingerprint,
  parseDialInMachineFrame,
  type SandboxOperationScope,
  SandboxPermissionUnsupportedError,
} from "@capybara-hq/plugin-sdk";
import {
  type BindInstanceResult,
  DEVICE_CLOSE_PROVIDER_OFF,
  DEVICE_DIAL_IN_PROTOCOL,
  parseDeviceFrame,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DELETED_MESSAGE,
  DISCONNECTED_MESSAGE,
  deploymentOutdatedMessage,
  foreignProtocolMessage,
  OUTDATED_MESSAGE,
  outdatedMessage,
  REPLACED_MESSAGE,
} from "../src/client.js";
import { start } from "../src/commands/start.js";
import { connectionDir, machineDirOfConnection } from "../src/connections.js";
import { ConsentStore } from "../src/consent/consent-store.js";
import type { Dialog } from "../src/consent/dialog.js";
import { MACHINE_DIALOGS } from "../src/consent/dialog-budget.js";
import type { ConnectionNetns } from "../src/exec/linux-netns.js";
import type { MacSelfCheckInput } from "../src/exec/mac-self-check.js";
import type { MacWorkerRequest } from "../src/exec/operation-worker.js";
import type { EnvironmentInputs } from "../src/exec/runtime-manifest.js";
import { serveServiceOp } from "../src/services/ops.js";
import {
  CREDENTIAL_CHANGED_MESSAGE,
  connectStaged,
  KERNEL_STOPPED_MESSAGE,
  PROVIDER_OFF_MESSAGE,
} from "../src/staged-connect.js";
import { createStagedDevice, HOST_RECORD_DIR, UNBOUND_SUPPORT } from "../src/staged-device.js";
import { PROGRAM_RUN_ID } from "../src/staged-session.js";
import { type Credential, writeCredential } from "../src/state.js";
import { FakeKernel } from "./fake-kernel.js";
import { signedHostStarts } from "./helpers/no-widening.js";
import { createFakePasskey } from "./helpers/signing.js";
import { listenEcho } from "./service-fixture.js";

/** The home: `~/.capybara/device` (state), `devices/<id>`, `workspace/<id>` beside it. */
let root: string;
let state: string;
let deviceDir: string;
let workspace: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "device-staged-")));
  // the machine layout: this connection's state is <machine>/connections/<id>
  state = connectionDir(join(root, ".capybara", "device"), "d");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  deviceDir = join(root, ".capybara", "devices", "d");
  workspace = join(root, ".capybara", "workspace", "d");
  mkdirSync(deviceDir, { recursive: true });
});
const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  rmSync(root, { recursive: true, force: true });
});
const signal = () => AbortSignal.timeout(10_000);
const G1 = "1700000000001";
const G2 = "1700000000002";
const B1 = "6f1e0a52-8f5b-4d5e-9a1c-1f0e2d3c4b51";
const B2 = "6f1e0a52-8f5b-4d5e-9a1c-1f0e2d3c4b52";
const credential = (over: Partial<Credential> = {}): Credential => ({
  url: "http://x.test",
  connectUrl: "ws://127.0.0.1:1/device/connect",
  credential: "cap_dev_a",
  orgId: "o",
  deviceId: "d",
  dir: deviceDir,
  protocol: 8,
  reconnectGraceSeconds: 120,
  maxFrameBytes: 69632,
  ...over,
});
const verified = (runtimeHash = "a".repeat(64)) => ({
  runtimeHash,
  helperHash: "b".repeat(64),
  imageFingerprint: "c".repeat(64),
});
/** The resource limits a kernel `create` still carries. */
const LIMITS = {
  cpu: 1,
  memoryMb: 512,
  diskMb: 1024,
  network: { kind: "allowlist", hosts: [] },
};
const request = (instanceGeneration: string, bindingId: string, previous: string | null) => ({
  instanceId: "d",
  instanceGeneration,
  bindingId,
  expectedPreviousGeneration: previous,
});

/** Workers that run until cancelled or finished; every launch is recorded. */
function workers(opts: { cancelRejects?: () => boolean } = {}) {
  const launched: MacWorkerRequest[] = [];
  const finishers: (() => void)[] = [];
  const cancelled: string[] = [];
  const startWorker = async (r: MacWorkerRequest) => {
    await r.beforeLaunch();
    await r.onLaunch({ pid: 123, token: "owned-fixture-worker" });
    launched.push(r);
    // a device service: the echo service listens on the socket the launch names, in-process
    if (r.kind === "exec" && r.service) {
      const svc = await listenEcho(r.args.env?.[DEVICE_SERVICE_SOCKET_ENV] as string);
      return {
        ready: Promise.resolve(),
        completion: svc.exited.then(
          () =>
            ({
              stdout: "",
              stderr: "",
              exitCode: 0,
              timedOut: false,
              truncated: false,
            }) as never,
        ),
        cancel: async () => {
          cancelled.push(r.scope.operationId);
          svc.exit(null);
        },
      };
    }
    let finish!: () => void;
    const completion = new Promise<never>((resolve) => {
      finish = () =>
        resolve({
          stdout: "",
          stderr: "",
          exitCode: 0,
          timedOut: false,
          truncated: false,
        } as never);
    });
    finishers.push(finish);
    return {
      ready: Promise.resolve(),
      completion,
      cancel: async () => {
        cancelled.push(r.scope.operationId);
        if (opts.cancelRejects?.()) throw new Error("the process does not end");
        finish();
      },
    };
  };
  return { launched, finishers, cancelled, startWorker };
}

function staged(
  o: {
    cred?: Credential;
    platform?: NodeJS.Platform;
    selfCheck?: string | null;
    verify?: () => Promise<void>;
    runtimeHash?: () => string;
    selfChecks?: (string | null)[];
    clock?: () => number;
    cancelRejects?: () => boolean;
    dispose?: () => Promise<void>;
    tempBase?: string;
    /** The owner's consent to running outside the sandbox (default on). */
    outside?: "on" | "off" | "never";
    /** The machine's dialog (default: the owner answers Not now). */
    dialog?: Dialog;
    /** Linux seams: the sandbox check, the connection's network namespace and the log. */
    sandboxCheck?: () => { ok: true } | { ok: false; reason: string };
    netns?: ConnectionNetns;
    log?: (line: string) => void;
    /** Host starts treated as signed (the lifecycle tests; the gate has its own). */
    signedHostStarts?: boolean;
  } = {},
) {
  const w = workers({ ...(o.cancelRejects && { cancelRejects: o.cancelRejects }) });
  // the owner allowed running approved calls outside the sandbox (the fixture's tasks do)
  const consent = new ConsentStore(state);
  if (!consent.exists()) {
    consent.initialize("off");
    if ((o.outside ?? "on") !== "off") consent.set("outsideSandbox", o.outside ?? "on");
  }
  const checks: MacSelfCheckInput[] = [];
  const verifications: { stageIn: string }[] = [];
  const environments: EnvironmentInputs[] = [];
  const device = createStagedDevice({
    cred: o.cred ?? credential(),
    stateDir: state,
    home: root,
    tempBase: o.tempBase ?? join(root, "tmp"),
    backendDependencies: { now: () => 1, watch: () => () => {} },
    sandboxCheck: o.sandboxCheck ?? (() => ({ ok: true })),
    ...(o.netns && { netns: o.netns }),
    ...(o.log && { log: o.log }),
    ...(o.signedHostStarts && { hostSignatures: signedHostStarts() }),
    platform: o.platform ?? "darwin",
    startWorker: w.startWorker,
    // host services start with this environment, never the login shell's
    hostLoginEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" }),
    // never a real system dialog in tests: the owner answers Not now
    consentDialog: o.dialog ?? { ask: async () => ({ answer: "not-now" as const }) },
    ...(o.dispose && { dispose: o.dispose }),
    selfCheckRetryMs: o.clock ? 100 : 0,
    ...(o.clock && { selfCheckNow: o.clock }),
    verifyRuntime: async (env, options) => {
      verifications.push(options);
      environments.push(env);
      await o.verify?.();
      return verified(o.runtimeHash?.());
    },
    selfCheck: async (input) => {
      checks.push(input);
      if (o.selfChecks) return o.selfChecks.shift() ?? null;
      return o.selfCheck === undefined ? null : o.selfCheck;
    },
  });
  const roots = { workspace, tmp: join(deviceDir, "tmp") };
  const scope = (operationId: string): SandboxOperationScope => ({
    operationId,
    // past the outside-sandbox dialog's margin on the fixture clock (1)
    admitBeforeMs: 100_000,
    deviceId: "d",
    rootConversationId: "r",
    profileRevision: 1,
    ceilingRevision: "c",
    profile: "full-access",
    actor: { accountId: "a", conversationId: "r" },
    tag: operationId,
    rules: {
      writeRoots: [workspace],
      privateHosts: [],
      publicNetwork: "open",
      outsideSandbox: true,
    },
  });
  const startTask = async (operationId: string) => {
    const bound = device.binder.current();
    if (!bound) throw new Error("unbound");
    mkdirSync(roots.tmp, { recursive: true });
    return bound.backend.background.start(bound.handle, scope(operationId), {
      command: "fixture",
      timeoutMs: 10000,
      maxOutputBytes: 4,
      taskId: operationId,
      outputPath: join(roots.tmp, `${operationId}.out`),
      retainUntilMs: 2000,
      signal: signal(),
    });
  };
  const startExec = async (operationId: string) => {
    const bound = device.binder.current();
    if (!bound) throw new Error("unbound");
    const op = await bound.backend.operation(bound.handle, scope(operationId), signal());
    return op.exec({ command: "fixture", timeoutMs: 10000, maxOutputBytes: 4, signal: signal() });
  };
  cleanups.push(() => {
    for (const f of w.finishers) f();
  });
  return { device, ...w, checks, verifications, environments, startTask, startExec };
}

describe("staged device parts (W3-M)", () => {
  it("verifies the installed runtime staging it in the state directory, and attests each generation's hash", async () => {
    let hash = "a".repeat(64);
    const s = staged({ runtimeHash: () => hash });
    await s.device.binder.bind(request(G1, B1, null), signal());
    expect(s.verifications).toEqual([{ stageIn: state }]);
    expect(s.checks.map((c) => c.runtimeHash)).toEqual(["a".repeat(64)]);
    hash = "e".repeat(64);
    await s.device.binder.bind(request(G2, B2, G1), signal());
    // the new generation's self-check and launches use the hash its own binding attested
    expect(s.checks.map((c) => c.runtimeHash)).toEqual(["a".repeat(64), "e".repeat(64)]);
    await s.startTask("op-1");
    expect(s.launched.at(-1)?.runtimeHash).toBe("e".repeat(64));
    // a restricted exec's HOME is the device's own sandbox home, next to its roots
    expect(s.launched.at(-1)?.sandboxHome).toBe(join(deviceDir, "home"));
    expect(s.checks[1]).toMatchObject({ stateDir: state, platform: "darwin" });
  });

  it("a sandboxed agent operation's fixed rules deny the install cache and other connections", async () => {
    const machine = machineDirOfConnection(state);
    // another connection: its state, device directory, workspace and temporary directory
    const other = connectionDir(machine, "other-dev");
    mkdirSync(other, { recursive: true });
    mkdirSync(join(root, ".capybara", "devices", "other-dev"), { recursive: true });
    mkdirSync(join(root, ".capybara", "workspace", "other-dev"), { recursive: true });
    mkdirSync(join(root, "tmp", "capybara-op-other-dev"), { recursive: true });
    mkdirSync(join(root, "tmp", "capybara-op-d"), { recursive: true });
    const s = staged();
    await s.device.binder.bind(request(G1, B1, null), signal());
    const bound = s.device.binder.current();
    if (!bound) throw new Error("unbound");
    const op = await bound.backend.operation(
      bound.handle,
      {
        operationId: "scoped-1",
        admitBeforeMs: Date.now() + 30_000,
        deviceId: "d",
        rootConversationId: "r",
        profileRevision: 1,
        ceilingRevision: "c",
        profile: "request-approval",
        actor: { accountId: "a", conversationId: "r" },
        tag: "scoped-1",
        rules: { writeRoots: [workspace], privateHosts: [], publicNetwork: "open" },
      },
      signal(),
    );
    const running = op.exec({
      command: "true",
      timeoutMs: 1000,
      maxOutputBytes: 4,
      signal: signal(),
    });
    await vi.waitFor(() => expect(s.launched.length).toBeGreaterThan(0));
    const fixed = s.launched.at(-1)?.fixed;
    expect(fixed?.denyRead).toEqual(
      expect.arrayContaining([
        join(root, ".capybara", "devices", ".install-cache"),
        join(root, ".capybara", "device"),
        other,
        join(root, ".capybara", "devices", "other-dev"),
        join(root, ".capybara", "workspace", "other-dev"),
        join(root, "tmp", "capybara-op-other-dev"),
      ]),
    );
    // this connection's own workspace and temporary directory stay usable
    expect(fixed?.denyRead).not.toContain(workspace);
    expect(fixed?.denyRead).not.toContain(join(root, "tmp", "capybara-op-d"));
    expect(fixed?.ownFreeRoot).toBe(workspace);
    for (const f of s.finishers) f();
    await running.catch(() => undefined);
  });

  it("macOS reports restricted support only after the self-check at bind passed", async () => {
    const answer = (await staged().device.binder.bind(
      request(G1, B1, null),
      signal(),
    )) as BindInstanceResult;
    expect(answer.permissionSupport).toEqual({
      version: 2,
      restricted: { filesystem: true, network: true, native: true, concurrentScopes: true },
      boundary: "operation",
      network: { openPublic: true, allowlist: true, perOperationHosts: true },
      outsideSandbox: true,
      background: true,
    });
  });

  it("macOS reports restricted support unavailable, with the reason, when the self-check fails", async () => {
    const s = staged({ selfCheck: "Restricted macOS execution does not hold here (exit 3)" });
    const answer = await s.device.binder.bind(request(G1, B1, null), signal());
    expect(answer.permissionSupport).toEqual({
      version: 2,
      restricted: null,
      boundary: "operation",
      network: { openPublic: false, allowlist: false, perOperationHosts: false },
      outsideSandbox: true,
      background: true,
      unavailableReason: "Restricted macOS execution does not hold here (exit 3)",
    });
    // a sandboxed command is refused with that reason; file operations run in this process
    const bound = s.device.binder.current();
    if (!bound) throw new Error("expected binding");
    const browse = await bound.backend.browse(
      bound.handle,
      {
        operationId: "browse-1",
        admitBeforeMs: 1000,
        deviceId: "d",
        accountId: "a",
        ceilingRevision: "c",
        readRoots: [workspace],
        tag: "browse-1",
      },
      signal(),
    );
    expect(await browse.stat(workspace, signal())).toMatchObject({ isDir: true });
    const op = await bound.backend.operation(
      bound.handle,
      {
        operationId: "sandboxed",
        admitBeforeMs: Date.now() + 30_000,
        deviceId: "d",
        rootConversationId: "r",
        profileRevision: 1,
        ceilingRevision: "c",
        profile: "request-approval",
        actor: { accountId: "a", conversationId: "r" },
        tag: "sandboxed",
        rules: { writeRoots: [workspace], privateHosts: [], publicNetwork: "open" },
      },
      signal(),
    );
    await expect(
      op.exec({ command: "true", timeoutMs: 1000, maxOutputBytes: 4, signal: signal() }),
    ).rejects.toThrow(/does not hold here/);
  });

  /** A fake connection namespace: records its lifecycle, never starts a process. */
  const fakeNetns = () => {
    const calls: string[] = [];
    const netns = {
      calls,
      pid: 4242,
      start: async () => {
        calls.push("start");
      },
      checkEgressInvariant: async () => {
        calls.push("egress");
      },
      stop: async () => {
        calls.push("stop");
      },
    };
    return netns as typeof netns & ConnectionNetns;
  };
  const sandboxedScope = (operationId: string): SandboxOperationScope => ({
    operationId,
    admitBeforeMs: Date.now() + 30_000,
    deviceId: "d",
    rootConversationId: "r",
    profileRevision: 1,
    ceilingRevision: "c",
    profile: "request-approval",
    actor: { accountId: "a", conversationId: "r" },
    tag: operationId,
    rules: { writeRoots: [workspace], privateHosts: [], publicNetwork: "open" },
  });

  it("Linux runs sandboxed commands in the connection's namespace with its overlay directory", async () => {
    const netns = fakeNetns();
    const s = staged({ platform: "linux", netns });
    const support = (await s.device.binder.bind(request(G1, B1, null), signal())).permissionSupport;
    expect(support.restricted).not.toBeNull();
    // no macOS self-check runs on Linux
    expect(s.checks).toEqual([]);
    const bound = s.device.binder.current();
    if (!bound) throw new Error("unbound");
    const op = await bound.backend.operation(bound.handle, sandboxedScope("linux-1"), signal());
    const running = op.exec({
      command: "true",
      timeoutMs: 1000,
      maxOutputBytes: 4,
      signal: signal(),
    });
    await vi.waitFor(() => expect(s.launched).toHaveLength(1));
    const launched = s.launched[0];
    expect(launched?.linuxNetnsPid).toBe(4242);
    expect(launched?.overlayDir).toBe(join(state, "overlay"));
    expect(launched?.caseFolding).toBeInstanceOf(Map);
    expect(launched?.background).toBeUndefined();
    expect(netns.calls).toEqual(["start", "egress"]);
    for (const f of s.finishers) f();
    await running;
    // a background command's overlay is merged while it runs too
    const bg = await bound.backend.background.start(bound.handle, sandboxedScope("linux-bg"), {
      command: "sleep 1",
      timeoutMs: 1000,
      maxOutputBytes: 4,
      taskId: "linux-bg",
      outputPath: join(workspace, "linux-bg.out"),
      retainUntilMs: Date.now() + 60_000,
      signal: signal(),
    });
    expect(bg.operationId).toBe("linux-bg");
    expect(s.launched[1]).toMatchObject({ background: true, linuxNetnsPid: 4242 });
    // the same case-folding answers are reused by the connection's next command
    expect(s.launched[1]?.caseFolding).toBe(launched?.caseFolding);
    // every terminal end stops the namespace
    await s.device.dispose();
    expect(netns.calls.at(-1)).toBe("stop");
  });

  it("Linux reports sandboxed commands unavailable with the sandbox check's reason", async () => {
    const s = staged({
      platform: "linux",
      netns: fakeNetns(),
      sandboxCheck: () => ({ ok: false, reason: "Linux 5.11 or later is needed for overlays" }),
    });
    const support = (await s.device.binder.bind(request(G1, B1, null), signal())).permissionSupport;
    expect(support.restricted).toBeNull();
    expect(support.unavailableReason).toContain("Linux 5.11");
  });

  it("Linux removes the overlays a previous run left, and says so once", async () => {
    const overlay = join(state, "overlay");
    mkdirSync(join(overlay, "abc123", "0", "upper"), { recursive: true });
    mkdirSync(join(overlay, "def456"), { recursive: true });
    const logs: string[] = [];
    staged({ platform: "linux", netns: fakeNetns(), log: (l) => logs.push(l) });
    expect(readdirSync(overlay)).toEqual([]);
    expect(logs.filter((l) => l.includes("overlay"))).toEqual([
      expect.stringContaining("Removed 2 overlay(s)"),
    ]);
    staged({ platform: "linux", netns: fakeNetns(), log: (l) => logs.push(l) });
    expect(logs.filter((l) => l.includes("overlay"))).toHaveLength(1);
  });

  it("a Linux device service joins the connection's namespace", async () => {
    const netns = fakeNetns();
    const s = staged({ platform: "linux", netns });
    await s.device.binder.bind(request(G1, B1, null), signal());
    await s.device.create(signal());
    await s.device.services.ensure(
      {
        name: "tx.echo",
        entry: "main.js",
        args: [],
        files: { "main.js": new Uint8Array(Buffer.from("// echo")) },
      },
      { kind: "allowlist", hosts: [] },
      signal(),
    );
    expect(s.launched.find((r) => r.service)?.linuxNetnsPid).toBe(4242);
    await s.device.services.stopAll({ includeHost: true, signal: signal() });
  });

  it("hello carries consent and no owner ceiling", async () => {
    const s = staged();
    const { body } = await s.device.report();
    expect(body.features).toEqual(["networkReport", "projects", "hostServices"]);
    expect(body.consent).toEqual({
      epoch: expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/),
      revision: 2,
      outsideSandbox: "on",
      hostServices: "off",
      services: [],
    });
    for (const key of ["ownerCeiling", "policy", "mode"]) expect(body).not.toHaveProperty(key);
    expect(body.roots.workspace).toBe(workspace);
    expect(() => parseDeviceFrame(body, "hello")).not.toThrow();
    // a consent file that cannot be trusted reports everything never
    writeFileSync(join(state, "consent.json"), "not json", { mode: 0o600 });
    expect((await s.device.report()).body.consent).toMatchObject({
      outsideSandbox: "never",
      hostServices: "never",
    });
  });

  it("an unreadable consent file reports closed consent under a fresh, stable epoch", async () => {
    const s = staged();
    const good = s.device.consentReport();
    writeFileSync(join(state, "consent.json"), "not json", { mode: 0o600 });
    const closed = s.device.consentReport();
    // a new epoch, so the kernel and device-local accept it as a new state, not "not newer"
    expect(closed).toEqual({
      epoch: expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/),
      revision: 0,
      outsideSandbox: "never",
      hostServices: "never",
      services: [],
    });
    expect(closed.epoch).not.toBe(good.epoch);
    // repeated reports while the file stays unreadable keep that epoch (no churn)
    expect(s.device.consentReport().epoch).toBe(closed.epoch);
    expect((await s.device.report()).body.consent.epoch).toBe(closed.epoch);
    // a readable file again reports its own epoch, which differs from the closed one
    rmSync(join(state, "consent.json"));
    s.device.consent.initialize("off");
    const again = s.device.consentReport();
    expect(again.epoch).not.toBe(closed.epoch);
    expect(again.hostServices).toBe("off");
  });

  it("an unbound hello reports no capability; a bound one its generation and verified identity", async () => {
    const s = staged();
    const unbound = await s.device.report({ bootId: "boot-1" });
    expect(unbound.envelope.program).toMatchObject({ bootId: "boot-1" });
    expect(unbound.body).toMatchObject({
      instanceGeneration: null,
      permissionSupport: UNBOUND_SUPPORT,
      roots: { workspace },
    });
    expect(unbound.body.runtimeIdentity).toBeUndefined();
    expect(() => parseDeviceFrame(unbound.body, "hello")).not.toThrow();
    await s.device.binder.bind(request(G1, B1, null), signal());
    const bound = await s.device.report();
    expect(bound.body).toMatchObject({
      instanceGeneration: G1,
      runtimeIdentity: { ...verified(), instanceGeneration: G1 },
    });
    expect(bound.body.permissionSupport.restricted).not.toBeNull();
    expect(() => parseDeviceFrame(bound.body, "hello")).not.toThrow();
  });

  it("create reports the roots and drops the bound generation's background tasks only", async () => {
    const s = staged();
    // unbound: nothing to drop
    expect(await s.device.create(signal())).toEqual({
      roots: {
        workspace,
        skills: join(deviceDir, "skills"),
        tmp: join(deviceDir, "tmp"),
      },
    });
    await s.device.binder.bind(request(G1, B1, null), signal());
    const ref = await s.startTask("task-1");
    const running = s.startExec("exec-1");
    await vi.waitFor(() => expect(s.launched.length).toBe(2));
    await s.device.create(signal());
    expect(s.cancelled).toEqual(["task-1"]);
    const bound = s.device.binder.current();
    if (!bound) throw new Error("expected binding");
    expect(
      (await bound.backend.background.stop(bound.handle, ref, { graceMs: 0, signal: signal() }))
        .outcome,
    ).toBe("stopped");
    for (const f of s.finishers) f();
    await running;
    // a removed device directory is never recreated empty
    rmSync(deviceDir, { recursive: true, force: true });
    await expect(s.device.create(signal())).rejects.toBeInstanceOf(FileSystemGoneError);
  });

  const echoSpec = {
    name: "tx.echo",
    entry: "main.js",
    args: [],
    files: { "main.js": new Uint8Array(Buffer.from("// echo")) },
  };
  const allowlist = { kind: "allowlist" as const, hosts: ["a.example.com"] };

  it("a new generation's backend stops every device service", async () => {
    const s = staged();
    await s.device.binder.bind(request(G1, B1, null), signal());
    await s.device.create(signal());
    await s.device.services.ensure(echoSpec, allowlist, signal());
    expect(s.device.services.status("tx.echo").state).toBe("running");
    await s.device.binder.bind(request(G2, B2, G1), signal());
    expect(s.device.services.status("tx.echo").state).toBe("stopped");
  });

  it("outside-sandbox call shows the dialog when off and runs after Allow", async () => {
    const asked: unknown[] = [];
    const s = staged({
      outside: "off",
      dialog: {
        ask: async (q) => {
          asked.push(q);
          return { answer: "allow" };
        },
      },
    });
    await s.device.binder.bind(request(G1, B1, null), signal());
    const running = s.startExec("outside-1");
    await vi.waitFor(() => expect(s.launched.length).toBe(1));
    expect(asked).toEqual([{ kind: "outside-sandbox" }]);
    expect(s.device.consent.readFile().outsideSandbox).toBe("on");
    expect(s.launched[0]?.rules.outsideSandbox).toBe(true);
    for (const f of s.finishers) f();
    await running;
    // on now: the next call runs without another dialog
    const again = s.startExec("outside-2");
    await vi.waitFor(() => expect(s.launched.length).toBe(2));
    expect(asked).toHaveLength(1);
    for (const f of s.finishers) f();
    await again;
  });

  it("never refuses outside-sandbox calls with outside_sandbox_refused", async () => {
    const ask = vi.fn(async () => ({ answer: "allow" as const }));
    const s = staged({ outside: "never", dialog: { ask } });
    await s.device.binder.bind(request(G1, B1, null), signal());
    await expect(s.startExec("outside-never")).rejects.toThrow(
      /^outside_sandbox_refused\[never\]: /,
    );
    expect(ask).not.toHaveBeenCalled();
    expect(s.launched).toHaveLength(0);
  });

  it.each(["not-now", "timeout", "never"] as const)(
    "an outside-sandbox call never reaches the worker without the owner's consent (%s)",
    async (answer) => {
      const s = staged({ outside: "off", dialog: { ask: async () => ({ answer }) } });
      await s.device.binder.bind(request(G1, B1, null), signal());
      // never refuses; not now and no answer leave the question open (consent_needed)
      const code = answer === "never" ? /^outside_sandbox_refused\[never\]: / : /^consent_needed\[/;
      await expect(s.startExec(`outside-${answer}`)).rejects.toThrow(code);
      await expect(s.startTask(`task-${answer}`)).rejects.toThrow(code);
      expect(s.launched).toHaveLength(0);
      expect(s.device.consent.readFile().outsideSandbox).toBe(answer === "never" ? "never" : "off");
    },
  );

  it("caps consent dialogs machine-wide: past the budget no dialog, rate_limited", async () => {
    const ask = vi.fn(async () => ({ answer: "not-now" as const }));
    const s = staged({ outside: "off", dialog: { ask } });
    await s.device.binder.bind(request(G1, B1, null), signal());
    for (let i = 0; i < MACHINE_DIALOGS; i++)
      await expect(s.startExec(`outside-cap-${i}`)).rejects.toThrow(/Not now/);
    await expect(s.startExec("outside-cap-last")).rejects.toThrow(/as many consent dialogs/);
    expect(ask).toHaveBeenCalledTimes(MACHINE_DIALOGS);
    expect(s.launched).toHaveLength(0);
  });

  it("machine stop exact-stops every owned operation and admits nothing new", async () => {
    const s = staged();
    expect(await s.device.cancelOwners(signal())).toEqual([]);
    await s.device.binder.bind(request(G1, B1, null), signal());
    await s.startTask("task-1");
    const running = s.startExec("exec-1");
    await vi.waitFor(() => expect(s.launched.length).toBe(2));
    const outcomes = await s.device.cancelOwners(signal());
    expect(outcomes.map((o) => o.result.outcome)).toEqual(["stopped", "stopped"]);
    expect(s.cancelled.sort()).toEqual(["exec-1", "task-1"]);
    await running;
    await expect(s.startTask("task-2")).rejects.toBeInstanceOf(SandboxPermissionUnsupportedError);
  });
});

describe("staged device parts: fix round", () => {
  it("a failed self-check is retried by the next report, not kept for the generation (M-4)", async () => {
    let clock = 0;
    const s = staged({ selfChecks: ["busy machine", null], clock: () => clock });
    const answer = await s.device.binder.bind(request(G1, B1, null), signal());
    expect(answer.permissionSupport.restricted).toBeNull();
    expect(answer.permissionSupport.unavailableReason).toBe("busy machine");
    // a restricted operation is refused with that reason meanwhile
    expect((await s.device.report()).body.permissionSupport.restricted).toBeNull();
    expect(s.checks).toHaveLength(1);
    clock = 150;
    // the next hello retries it on the same generation's backend
    const hello = await s.device.report();
    expect(hello.body.permissionSupport.restricted).not.toBeNull();
    expect(s.checks).toHaveLength(2);
    expect(s.device.binder.current()?.binding.instanceGeneration).toBe(G1);
  });

  it("dispose releases what construction acquired (M-5)", async () => {
    const dispose = vi.fn(async () => {});
    await staged({ dispose }).device.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

describe("staged connection (W3-M)", () => {
  async function kernel() {
    const k = new FakeKernel();
    await k.start();
    cleanups.push(() => k.stop());
    return k;
  }
  const ready = (k: FakeKernel, conn: number) => k.ready(conn);
  const res = (k: FakeKernel, id: string) => k.answer(id);
  const send = (k: FakeKernel, conn: number, id: string, op: string, args: object) =>
    k.request(conn, id, op, args);

  it("sends x-capybara-device-protocol capybara-device/8", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    await k.waitFor("hello", () => k.of("hello")[0]);
    expect(k.headers[0]?.["x-capybara-device-protocol"]).toBe("capybara-device/8");
    expect(k.headers[0]?.["x-capybara-device-protocol"]).toBe(DEVICE_DIAL_IN_PROTOCOL);
    expect(k.headers[0]?.authorization).toBe("Bearer cap_dev_a");
  });

  it("hello envelope carries program facts and the body carries the consent", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, {
      err: () => {},
      bootId: "boot-1",
      programVersion: "9.9.9",
    });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    const raw = await k.waitFor("hello", () => k.of("hello")[0]);
    // the kernel's strict envelope parser accepts it as sent
    const hello = parseDialInMachineFrame(JSON.stringify(raw), 69632);
    if (hello.type !== "hello") throw new Error("expected a hello");
    expect(hello).toEqual({
      type: "hello",
      protocol: "capybara-device/8",
      // this process's run: every connection it makes names the same one
      programRunId: PROGRAM_RUN_ID,
      program: {
        version: "9.9.9",
        // the staged device's platform (the fixture defaults to darwin), not the test host's
        os: "darwin",
        arch: process.arch,
        bootId: "boot-1",
      },
      transport: { maxFrameBytes: 69632, binaryStreamData: true },
      body: expect.any(Object),
    });
    // the body is the device protocol's: the owner's ceiling and no program fact
    const body = parseDeviceFrame(hello.body, "hello");
    expect(body.consent).toEqual(s.device.consent.read());
    expect(body).not.toHaveProperty("ownerCeiling");
    expect(body.instanceGeneration).toBeNull();
    for (const key of ["protocol", "programVersion", "os", "arch", "bootId", "programRunId"])
      expect(hello.body).not.toHaveProperty(key);
    // no policy op is served any more: the deployment changes no policy on this machine
    const announced = (hello.body as { features?: unknown[] }).features ?? [];
    expect(announced).not.toContain("policyOp");
    expect(announced).not.toContain("policyOpId");
    expect(hello.body).not.toHaveProperty("recentOps");
  });

  it("against a kernel without binary stream data, the next hello drops the offer", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    const first = await k.waitFor("hello", () => k.of("hello", 0)[0]);
    expect(first.transport).toEqual({ maxFrameBytes: 69632, binaryStreamData: true });
    // a kernel released before the offer: its strict envelope knows only maxFrameBytes
    expect(Object.keys(first.transport)).not.toEqual(["maxFrameBytes"]);
    k.sockets[0]?.close(4400, "invalid frame");
    const second = await k.waitFor("second hello", () => k.of("hello", 1)[0], 15_000);
    expect(second.transport).toEqual({ maxFrameBytes: 69632 });
    // that kernel accepts it, and the machine is served on JSON stream data
    ready(k, 1);
    send(k, 1, "c1", "create", { limits: LIMITS });
    expect(await res(k, "c1")).toMatchObject({ ok: true });
  });

  it("an unbound hello, then the binding and lifecycle over the socket", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    const hello = await k.waitFor("hello", () => k.of("hello")[0]);
    expect(hello).toMatchObject({
      body: { instanceGeneration: null },
      transport: { maxFrameBytes: 69632 },
    });
    ready(k, 0);
    send(k, 0, "b1", "bindInstance", request(G1, B1, null));
    expect(await res(k, "b1")).toMatchObject({ ok: true, result: { instanceGeneration: G1 } });
    send(k, 0, "c1", "create", { limits: LIMITS });
    expect(await res(k, "c1")).toMatchObject({
      ok: true,
      result: { roots: { workspace } },
    });
  });

  it("the owner changing the consent on the machine is reported as an event", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null, consentPollMs: 10 });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    const hello = await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    s.device.consent.set("hostServices", "never");
    const event = await k.waitFor("event", () => k.of("event")[0]);
    const body = parseDeviceFrame(event.body, "event");
    expect(body).toEqual({ type: "consent", consent: s.device.consent.read() });
    if (body.type !== "consent") throw new Error("expected a consent event");
    expect(body.consent.epoch).toBe(hello.body.consent.epoch);
    expect(body.consent.revision).toBe(hello.body.consent.revision + 1);
    // nothing more while nothing changes
    await new Promise((r) => setTimeout(r, 80));
    expect(k.of("event")).toHaveLength(1);
    // a removed file comes back with a new epoch, and that is announced too
    rmSync(join(state, "consent.json"));
    const next = await k.waitFor("second event", () => k.of("event")[1]);
    expect(next.body.consent.epoch).not.toBe(hello.body.consent.epoch);
  });

  it("the hello carries the pinned keys and their revision; a change sends the keys event", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null, consentPollMs: 10 });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    const hello = await k.waitFor("hello", () => k.of("hello")[0]);
    // no keys yet: none listed, the empty revision
    expect(hello.body.keys).toBeUndefined();
    expect(hello.body.keysRevision).toEqual({ epoch: "none", revision: 0 });
    ready(k, 0);
    const laptop = await createFakePasskey({ rpId: "x.test", origin: "https://x.test" });
    s.device.signatures.keys.enroll([laptop.key], Date.now());
    const event = await k.waitFor("keys event", () =>
      k.of("event").find((e) => e.body.type === "keys"),
    );
    const body = parseDeviceFrame(event.body, "event");
    expect(body).toEqual({
      type: "keys",
      keys: [
        { keyId: laptop.key.keyId, fingerprint: await keyFingerprint(laptop.key.publicKeySpki) },
      ],
      keysRevision: s.device.signatures.keys.revision(),
    });
    // the next hello reports them too
    const next = await s.device.report();
    expect(next.body.keys).toEqual((body as { keys: unknown }).keys);
    expect(next.body.keysRevision).toEqual(s.device.signatures.keys.revision());
  });

  it("a kernel stop frame (drain) refuses new work, waits for the owned work and exits 0", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "b1", "bindInstance", request(G1, B1, null));
    await res(k, "b1");
    await s.startTask("task-1");
    k.send(0, { type: "stop", reason: "drain" });
    send(k, 0, "c1", "create", { limits: LIMITS });
    expect(await res(k, "c1")).toMatchObject({ ok: false, error: { kind: "unsupported" } });
    for (const f of s.finishers) f();
    expect(await conn.done).toBe(0);
    expect(s.cancelled).toEqual([]);
  });

  // The kernel's revocation, deletion and replacement send `stop` right before the close: the
  // close code still names why the program ends.
  for (const [ending, close, expected] of [
    ["revoked", [4003, "the machine was disconnected"], DISCONNECTED_MESSAGE],
    ["deleted", [4003, "the device was deleted"], DELETED_MESSAGE],
    ["replaced", [4002, "replaced by a newer connection"], REPLACED_MESSAGE],
    ["no close", undefined, KERNEL_STOPPED_MESSAGE],
  ] as const)
    it(`a kernel stop frame (stop) then ${ending} stops the owned work and says why`, async () => {
      const k = await kernel();
      const s = staged({ cred: credential({ connectUrl: k.url }) });
      const errs: string[] = [];
      const conn = connectStaged(s.device, {
        err: (l) => errs.push(l),
        bootId: null,
        sleep: async () => {},
        closeTimeoutMs: 50,
      });
      await k.waitFor("hello", () => k.of("hello")[0]);
      ready(k, 0);
      send(k, 0, "b1", "bindInstance", request(G1, B1, null));
      await res(k, "b1");
      await s.startTask("task-1");
      k.send(0, { type: "stop", reason: "stop" });
      await vi.waitFor(() => expect(s.cancelled).toEqual(["task-1"]));
      if (close) k.sockets[0]?.close(close[0], close[1]);
      expect(await conn.done).toBe(0);
      expect(errs).toContain(expected);
      // it never reconnects
      expect(k.sockets).toHaveLength(1);
    });

  it("a frame that is not a valid kernel envelope closes the socket with 4400", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null, sleep: async () => {} });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    const closed = new Promise<number>((r) => k.sockets[0]?.once("close", (code) => r(code)));
    // the flat protocol 4 request: not an envelope
    k.send(0, { type: "req", id: "r1", op: "create", args: { limits: LIMITS }, deadlineMs: 5000 });
    expect(await closed).toBe(4400);
    expect(k.of("res")).toEqual([]);
  });

  it("an answer produced while disconnected waits the credential's grace and reaches the next socket (B-3, B-4)", async () => {
    const k = await kernel();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const s = staged({ cred: credential({ connectUrl: k.url }), verify: () => held });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null, sleep: async () => {} });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    await k.waitFor("hello", () => k.of("hello", 0)[0]);
    ready(k, 0);
    send(k, 0, "b1", "bindInstance", request(G1, B1, null));
    await vi.waitFor(() => expect(s.verifications.length).toBe(1));
    // the socket drops while the bind verifies; the answer is held for the next socket
    k.sockets[0]?.terminate();
    await k.waitFor("second hello", () => k.of("hello", 1)[0]);
    release();
    const state = s.device.states.for(credential({ connectUrl: k.url }));
    await vi.waitFor(() => expect(state.pending.has("b1")).toBe(true));
    expect(state.graceMs).toBe(120_000);
    ready(k, 1);
    expect(await res(k, "b1")).toMatchObject({ ok: true, result: { bindingId: B1 } });
    expect(k.frames.find((f) => f.frame.id === "b1")?.conn).toBe(1);
  });

  it("a kernel stop frame then close 4004 keeps reconnecting and admits work again", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const errs: string[] = [];
    let ended = false;
    const conn = connectStaged(s.device, {
      err: (l) => errs.push(l),
      bootId: null,
      sleep: async () => {},
      closeTimeoutMs: 50,
      lang: "en",
    });
    void conn.done.then(() => {
      ended = true;
    });
    await k.waitFor("hello", () => k.of("hello", 0)[0]);
    ready(k, 0);
    send(k, 0, "b1", "bindInstance", request(G1, B1, null));
    await res(k, "b1");
    await s.startTask("task-1");
    k.send(0, { type: "stop", reason: "stop" });
    await vi.waitFor(() => expect(s.cancelled).toEqual(["task-1"]));
    k.sockets[0]?.close(DEVICE_CLOSE_PROVIDER_OFF, "provider off");
    // still off at the next hello: refused again, said once
    await k.waitFor("second hello", () => k.of("hello", 1)[0]);
    k.sockets[1]?.close(DEVICE_CLOSE_PROVIDER_OFF, "provider off");
    await k.waitFor("third hello", () => k.of("hello", 2)[0], 5000);
    expect(errs.filter((l) => l === PROVIDER_OFF_MESSAGE.en)).toHaveLength(1);
    // past the kernel stop's close timeout the program still serves
    await new Promise((r) => setTimeout(r, 120));
    expect(ended).toBe(false);
    // the provider is on again: new work is admitted
    ready(k, 2);
    await expect(s.startTask("task-2")).resolves.toMatchObject({ operationId: "task-2" });
    for (const f of s.finishers) f();
    conn.stop();
    expect(await conn.done).toBe(0);
  });

  it("close 4004 while the kernel stop still stops services: work is admitted after reconnect", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    // the kernel stop's service stop is held until the test releases it
    let holding = false;
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const stopAll = s.device.services.stopAll.bind(s.device.services);
    const spy = vi.spyOn(s.device.services, "stopAll").mockImplementation(async (opts) => {
      if (holding && !opts.includeHost) await held;
      return stopAll(opts);
    });
    const conn = connectStaged(s.device, {
      err: () => {},
      bootId: null,
      sleep: async () => {},
      closeTimeoutMs: 50,
      lang: "en",
    });
    await k.waitFor("hello", () => k.of("hello", 0)[0]);
    ready(k, 0);
    send(k, 0, "b1", "bindInstance", request(G1, B1, null));
    await res(k, "b1");
    await s.startTask("task-1");
    holding = true;
    k.send(0, { type: "stop", reason: "stop" });
    await vi.waitFor(() =>
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ includeHost: false })),
    );
    // 4004 arrives while the stop's stopAll is still pending
    k.sockets[0]?.close(DEVICE_CLOSE_PROVIDER_OFF, "provider off");
    await vi.waitFor(() =>
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ includeHost: true })),
    );
    expect(s.cancelled).toEqual([]);
    release();
    await vi.waitFor(() => expect(s.cancelled).toEqual(["task-1"]));
    await k.waitFor("second hello", () => k.of("hello", 1)[0]);
    ready(k, 1);
    // the stop's drain ended after the stop settled: new work is admitted
    await expect(s.startTask("task-2")).resolves.toMatchObject({ operationId: "task-2" });
    for (const f of s.finishers) f();
    conn.stop();
    expect(await conn.done).toBe(0);
  });

  it("a machine stop exact-stops the owned work, answers, and ends the program", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const errs: string[] = [];
    const conn = connectStaged(s.device, { err: (l) => errs.push(l), bootId: null });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "b1", "bindInstance", request(G1, B1, null));
    await res(k, "b1");
    await s.startTask("task-1");
    send(k, 0, "s1", "stop", { reason: "revoked" });
    expect(await res(k, "s1")).toMatchObject({ ok: true, result: null });
    expect(await conn.done).toBe(0);
    expect(s.cancelled).toEqual(["task-1"]);
    expect(errs).toContain(DISCONNECTED_MESSAGE);
  });

  it("drain waits for the owned work, then ends with 0", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "b1", "bindInstance", request(G1, B1, null));
    await res(k, "b1");
    await s.startTask("task-1");
    let ended = false;
    void conn.done.then(() => {
      ended = true;
    });
    conn.drain();
    // new admissions are refused while the task runs
    send(k, 0, "c1", "create", { limits: LIMITS });
    expect(await res(k, "c1")).toMatchObject({ ok: false, error: { kind: "unsupported" } });
    expect(ended).toBe(false);
    for (const f of s.finishers) f();
    expect(await conn.done).toBe(0);
    expect(s.cancelled).toEqual([]);
  });

  it("stop exact-stops the owned work before it ends", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "b1", "bindInstance", request(G1, B1, null));
    await res(k, "b1");
    await s.startTask("task-1");
    conn.stop();
    expect(await conn.done).toBe(0);
    expect(s.cancelled).toEqual(["task-1"]);
  });

  it("a changed credential discards the old state, stops its work and exits 1", async () => {
    const k = await kernel();
    const cred = credential({ connectUrl: k.url });
    let current = cred;
    const s = staged({ cred, signedHostStarts: true });
    const errs: string[] = [];
    const conn = connectStaged(s.device, {
      err: (l) => errs.push(l),
      bootId: null,
      sleep: async () => {},
      credential: () => current,
    });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "b1", "bindInstance", request(G1, B1, null));
    await res(k, "b1");
    await s.startTask("task-1");
    const old = s.device.states.for(cred);
    current = { ...cred, credential: "cap_dev_b" };
    k.sockets[0]?.terminate();
    expect(await conn.done).toBe(1);
    expect(old.discarded).toBe(true);
    expect(s.cancelled).toEqual(["task-1"]);
    expect(errs).toContain(CREDENTIAL_CHANGED_MESSAGE);
    expect(k.sockets).toHaveLength(1);
  });

  for (const ending of ["401", "4003"] as const) {
    it(`a terminal ${ending} stops the running foreground and background work before it ends (I-1)`, async () => {
      const k = await kernel();
      const s = staged({ cred: credential({ connectUrl: k.url }) });
      const conn = connectStaged(s.device, { err: () => {}, bootId: null, sleep: async () => {} });
      await k.waitFor("hello", () => k.of("hello")[0]);
      ready(k, 0);
      send(k, 0, "b1", "bindInstance", request(G1, B1, null));
      await res(k, "b1");
      await s.startTask("task-1");
      const running = s.startExec("exec-1");
      await vi.waitFor(() => expect(s.launched.length).toBe(2));
      if (ending === "401") {
        k.rejectWith = 401;
        k.sockets[0]?.terminate();
      } else k.sockets[0]?.close(4003, "revoked");
      expect(await conn.done).toBe(0);
      expect(s.cancelled.sort()).toEqual(["exec-1", "task-1"]);
      await running;
    });
  }

  // A 426 names the protocol the deployment serves this device with: an older deployment is to
  // be upgraded, not this program.
  for (const [kernelProtocol, expected] of [
    ["capybara-device/9", OUTDATED_MESSAGE],
    ["capybara-device/6", deploymentOutdatedMessage("capybara-device/6")],
    ["fake-dial-in/1", foreignProtocolMessage("fake-dial-in/1")],
    [undefined, OUTDATED_MESSAGE],
  ] as const) {
    it(`a kernel 426 naming ${kernelProtocol ?? "(unreadable)"} says which side to update`, async () => {
      const k = await kernel();
      k.rejectWith = 426;
      k.rejectBody =
        kernelProtocol === undefined
          ? undefined
          : {
              error: {
                code: "device.program_outdated",
                message: `This device is served with ${kernelProtocol}, not capybara-device/8.`,
              },
            };
      const s = staged({ cred: credential({ connectUrl: k.url }) });
      const errs: string[] = [];
      const conn = connectStaged(s.device, { err: (l) => errs.push(l), bootId: null });
      expect(await conn.done).toBe(1);
      expect(errs).toContain(expected);
    });
  }

  it("reads the kernel's own 426 sentence: plugin names and the install hint never match first", () => {
    const body = (expected: string) =>
      JSON.stringify({
        error: {
          code: "device.program_outdated",
          message: `This device is served by device-local2, which speaks ${expected}; this program speaks capybara-device/8. Update the program on the machine to the release that speaks this protocol (for capybara-device: npm install -g @capybara-hq/device), then start it again.`,
        },
      });
    expect(outdatedMessage(body("capybara-device/4"))).toBe(
      deploymentOutdatedMessage("capybara-device/4"),
    );
    expect(outdatedMessage(body("capybara-device/9"))).toBe(OUTDATED_MESSAGE);
  });

  it("a machine stop whose cancellations do not settle answers an error naming them (I-2)", async () => {
    const k = await kernel();
    let rejects = false;
    const s = staged({ cred: credential({ connectUrl: k.url }), cancelRejects: () => rejects });
    const errs: string[] = [];
    const conn = connectStaged(s.device, { err: (l) => errs.push(l), bootId: null });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "b1", "bindInstance", request(G1, B1, null));
    await res(k, "b1");
    await s.startTask("task-1");
    rejects = true;
    send(k, 0, "s1", "stop", { reason: "deleted" });
    const answer = await res(k, "s1");
    expect(answer).toMatchObject({ ok: false, error: { kind: "error" } });
    expect(answer.error.message).toMatch(/task-1/);
    expect(await conn.done).toBe(0);
    expect(errs.some((l) => /still stopping.*task-1/.test(l))).toBe(true);
    rejects = false;
  });

  it("stop logs what is still stopping when cancellations do not settle (I-2)", async () => {
    const k = await kernel();
    let rejects = false;
    const s = staged({ cred: credential({ connectUrl: k.url }), cancelRejects: () => rejects });
    const errs: string[] = [];
    const conn = connectStaged(s.device, { err: (l) => errs.push(l), bootId: null });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "b1", "bindInstance", request(G1, B1, null));
    await res(k, "b1");
    await s.startTask("task-1");
    rejects = true;
    conn.stop();
    expect(await conn.done).toBe(0);
    expect(errs.some((l) => /still stopping.*task-1/.test(l))).toBe(true);
    rejects = false;
  });

  it("drain waits until the held answers reached a socket (M-3)", async () => {
    const k = await kernel();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const s = staged({ cred: credential({ connectUrl: k.url }), verify: () => held });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null, sleep: async () => {} });
    await k.waitFor("hello", () => k.of("hello", 0)[0]);
    ready(k, 0);
    send(k, 0, "b1", "bindInstance", request(G1, B1, null));
    await vi.waitFor(() => expect(s.verifications.length).toBe(1));
    k.sockets[0]?.terminate();
    await k.waitFor("second hello", () => k.of("hello", 1)[0]);
    conn.drain();
    release();
    const state = s.device.states.for(credential({ connectUrl: k.url }));
    await vi.waitFor(() => expect(state.pending.has("b1")).toBe(true));
    let ended = false;
    void conn.done.then(() => {
      ended = true;
    });
    // drained of work, but an answer is still held: the program waits for a ready socket
    await new Promise((r) => setImmediate(r));
    expect(ended).toBe(false);
    ready(k, 1);
    expect(await res(k, "b1")).toMatchObject({ ok: true });
    expect(await conn.done).toBe(0);
  });

  it("drain gives up on held answers after the credential's grace (M-3)", async () => {
    const k = await kernel();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const s = staged({
      cred: credential({ connectUrl: k.url, reconnectGraceSeconds: 1 }),
      verify: () => held,
    });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null });
    await k.waitFor("hello", () => k.of("hello", 0)[0]);
    ready(k, 0);
    send(k, 0, "b1", "bindInstance", request(G1, B1, null));
    await vi.waitFor(() => expect(s.verifications.length).toBe(1));
    // no reconnect succeeds from here on
    k.rejectWith = 503;
    k.sockets[0]?.terminate();
    conn.drain();
    release();
    const started = Date.now();
    expect(await conn.done).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });
});

describe("start: the program's end stops host services", () => {
  const HOST_KEY = "ext.agents";
  // a real host process: it listens on its socket until it is stopped
  const HOST_MAIN = `require("node:net").createServer(() => {}).listen(process.env.${DEVICE_SERVICE_SOCKET_ENV});
process.on("SIGTERM", () => process.exit(0));
`;
  const hostEnsure = () => ({
    op: "service.ensure",
    host: true,
    spec: {
      name: HOST_KEY,
      entry: "main.cjs",
      args: [],
      files: { "main.cjs": Buffer.from(HOST_MAIN, "utf8").toString("base64") },
    },
  });
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let pids = 4500;

  /** `start` serving a staged device whose consented host service runs as a real process. */
  async function serving() {
    const k = new FakeKernel();
    await k.start();
    cleanups.push(() => k.stop());
    const cred = credential({ connectUrl: k.url });
    writeCredential(state, cred);
    const s = staged({ cred, signedHostStarts: true });
    // the owner allowed host services and these files on the machine
    const consent = new ConsentStore(state);
    consent.set("hostServices", "on");
    consent.allowService(
      HOST_KEY,
      deviceServiceFilesDigest({ "main.cjs": new Uint8Array(Buffer.from(HOST_MAIN, "utf8")) }),
      "main.cjs",
    );
    expect(await serveServiceOp(s.device.services, hostEnsure(), signal())).toMatchObject({
      ok: true,
      result: { state: "running" },
    });
    const pid = (
      JSON.parse(readFileSync(join(state, HOST_RECORD_DIR, `${HOST_KEY}.json`), "utf8")) as {
        pid: number;
      }
    ).pid;
    cleanups.push(() => s.device.services.stopAll({ includeHost: true, signal: signal() }));
    expect(alive(pid)).toBe(true);
    const proc = Object.assign(new EventEmitter(), { pid: pids++ });
    const errs: string[] = [];
    const states: { connection: string; reason?: string }[] = [];
    const ended = start({
      stateDir: state,
      out: () => {},
      err: (l) => errs.push(l),
      proc: proc as never,
      createStaged: () => s.device,
      connectStaged: (device, opts) =>
        connectStaged(device, {
          ...opts,
          bootId: null,
          sleep: async () => {},
          lang: "en",
          // what the live status (`status`) is told, recorded too
          onState: (st) => {
            states.push(st);
            opts?.onState?.(st);
          },
        }),
    });
    await k.waitFor("hello", () => k.of("hello")[0]);
    return { k, s, pid, proc, errs, ended, states };
  }
  /** The host service and its process are gone, and so is its run record. */
  async function hostStopped(s: ReturnType<typeof staged>, pid: number) {
    expect(s.device.services.status(HOST_KEY).state).toBe("stopped");
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
    expect(readdirSync(join(state, HOST_RECORD_DIR))).toEqual([]);
  }

  it.each([
    ["the device was deleted", DELETED_MESSAGE],
    ["the machine was disconnected", DISCONNECTED_MESSAGE],
  ] as const)("4003 stops host services and exits when %s", async (reason, message) => {
    const { k, s, pid, errs, ended } = await serving();
    k.sockets[0]?.close(4003, reason);
    expect(await ended).toBe(0);
    expect(errs).toContain(message);
    await hostStopped(s, pid);
  });

  it("a 401 stops running host services and the program exits", async () => {
    const { k, s, pid, errs, ended } = await serving();
    // the credential no longer authenticates: the reconnect is refused
    k.rejectWith = 401;
    k.sockets[0]?.terminate();
    expect(await ended).toBe(0);
    expect(errs).toContain(DISCONNECTED_MESSAGE);
    await hostStopped(s, pid);
  });

  it("a replaced machine (4002) stops running host services and the program exits", async () => {
    const { k, s, pid, errs, ended } = await serving();
    k.sockets[0]?.close(4002, "replaced");
    expect(await ended).toBe(0);
    expect(errs).toContain(REPLACED_MESSAGE);
    await hostStopped(s, pid);
  });

  it("a credential change stops running host services and the program exits", async () => {
    const { k, s, pid, errs, ended } = await serving();
    // a new login on the machine, read before the reconnect
    writeCredential(state, credential({ connectUrl: k.url, credential: "cap_dev_b" }));
    k.sockets[0]?.terminate();
    expect(await ended).toBe(1);
    expect(errs).toContain(CREDENTIAL_CHANGED_MESSAGE);
    await hostStopped(s, pid);
  });

  it("SIGTERM stops host services", async () => {
    const { s, pid, proc, ended } = await serving();
    proc.emit("SIGTERM");
    expect(await ended).toBe(0);
    await hostStopped(s, pid);
  });

  it("provider off (4004) stops every host service, then reconnects with backoff", async () => {
    const { k, s, pid, proc, errs, ended, states } = await serving();
    k.ready(0);
    k.sockets[0]?.close(DEVICE_CLOSE_PROVIDER_OFF, "provider off");
    await vi.waitFor(() => expect(s.device.services.status(HOST_KEY).state).toBe("stopped"));
    await hostStopped(s, pid);
    expect(errs.join("\n")).toContain(PROVIDER_OFF_MESSAGE.en);
    expect(readFileSync(join(state, "commands.log"), "utf8")).toContain(
      JSON.stringify(PROVIDER_OFF_MESSAGE.en),
    );
    // not a terminal end: it reconnects; while the provider stays off the kernel closes the
    // hello with 4004 again, and status says why
    await k.waitFor("second hello", () => k.of("hello", 1)[0]);
    k.sockets[1]?.close(DEVICE_CLOSE_PROVIDER_OFF, "provider off");
    await k.waitFor("third hello", () => k.of("hello", 2)[0]);
    expect(states).toContainEqual({ connection: "offline", reason: PROVIDER_OFF_MESSAGE.en });
    // the provider is on again: the kernel's owed stop of the already-stopped service answers ok
    k.ready(2);
    k.send(2, {
      type: "req",
      id: "owed-stop",
      deadlineMs: 5000,
      body: { op: "service.stop", name: HOST_KEY },
    });
    expect(await k.answer("owed-stop")).toMatchObject({ ok: true, result: null });
    proc.emit("SIGTERM");
    expect(await ended).toBe(0);
  });

  it("the provider-off line is said in the owner's language", () => {
    expect(PROVIDER_OFF_MESSAGE.en).toBe(
      "The organization has turned off the plugin that connects this computer (device-local). Host services were stopped. Ask an org admin to turn it back on; this computer reconnects by itself.",
    );
    expect(PROVIDER_OFF_MESSAGE.zh).toBe(
      "组织关闭了连接这台电脑的插件（device-local），主机服务已停止。请联系组织管理员重新打开；这台电脑会自动重连。",
    );
  });

  it("a network loss keeps host services running", async () => {
    const { k, s, pid, proc, ended } = await serving();
    // the connection drops; the program reconnects and serves on
    k.sockets[0]?.terminate();
    await k.waitFor("second hello", () => k.of("hello")[1]);
    expect(s.device.services.status(HOST_KEY).state).toBe("running");
    expect(alive(pid)).toBe(true);
    proc.emit("SIGTERM");
    expect(await ended).toBe(0);
    await hostStopped(s, pid);
  });
});
