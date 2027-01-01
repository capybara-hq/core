import { createPublicKey, randomUUID, verify } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEVICE_SERVICE_SOCKET_ENV,
  debtProofBytes,
  decodeLocalObservationMachineFrame,
  deviceServiceFilesDigest,
  encodeLocalObservationKernelFrame,
  encodeLocalObservationMachineFrame,
  encodeServiceEventFrame,
  FileSystemGoneError,
  parseDialInMachineFrame,
} from "@capybara-hq/plugin-sdk";
import {
  DEVICE_CLOSE_PROVIDER_OFF,
  DEVICE_DIAL_IN_PROTOCOL,
  parseDeviceFrame,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as bootIdentity from "../src/boot-id.js";
import { currentBootId } from "../src/boot-id.js";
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
import { DebtKeys } from "../src/debt-keys.js";
import type { ConnectionNetns } from "../src/exec/linux-netns.js";
import { macOrphanProcesses } from "../src/exec/mac-orphans.js";
import type { MacSelfCheckInput } from "../src/exec/mac-self-check.js";
import { SandboxRuntimeError } from "../src/exec/operation-types.js";
import type { MacWorkerRequest } from "../src/exec/operation-worker.js";
import type { EnvironmentInputs } from "../src/exec/runtime-manifest.js";
import { LEGACY_RESTART_PENDING } from "../src/legacy-settlement.js";
import { readOperations, updateOperations } from "../src/operations.js";
import { HostContainment } from "../src/services/host-containment.js";
import type { HostServiceEvents } from "../src/services/host-events.js";
import { serveServiceOp } from "../src/services/ops.js";
import { Placements } from "../src/services/placements.js";
import {
  CREDENTIAL_CHANGED_MESSAGE,
  connectStaged,
  KERNEL_STOPPED_MESSAGE,
  PROVIDER_OFF_MESSAGE,
  refusalTrusted,
} from "../src/staged-connect.js";
import { createStagedDevice, HOST_RECORD_DIR } from "../src/staged-device.js";
import { PROGRAM_RUN_ID } from "../src/staged-session.js";
import {
  type Credential,
  type CredentialPin,
  pinCredential,
  writeCredential,
} from "../src/state.js";
import { FakeKernel } from "./fake-kernel.js";
import { commandTag } from "./helpers/command-tag.js";
import { legacyJournal, proof } from "./helpers/legacy-journal.js";
import { macFixtureProcesses } from "./helpers/mac-fixture-processes.js";
import { scopedSweepHostLeftovers } from "./helpers/scoped-sweep.js";
import { echoLauncher, listenEcho } from "./service-fixture.js";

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
const baseline = { writeRoots: [], privateHosts: [], publicNetwork: "open" as const };
const credential = (over: Partial<Credential> = {}): Credential => ({
  url: "http://x.test",
  connectUrl: "ws://127.0.0.1:1/device/connect",
  credential: "cap_dev_a",
  orgId: "o",
  deviceId: "d",
  dir: deviceDir,
  protocol: 10,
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
  maxCommandSeconds: 60,
};
/** Workers that run until cancelled or finished; every launch is recorded. */
function workers(opts: { cancelRejects?: () => boolean } = {}) {
  const launched: MacWorkerRequest[] = [];
  const finishers: (() => void)[] = [];
  const cancelled: string[] = [];
  let notify!: (tag: string) => void;
  const firstCancellation = new Promise<string>((resolve) => {
    notify = resolve;
  });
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
          cancelled.push(r.tag);
          notify(r.tag);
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
        cancelled.push(r.tag);
        notify(r.tag);
        if (opts.cancelRejects?.()) throw new Error("the process does not end");
        finish();
      },
    };
  };
  return { launched, finishers, cancelled, firstCancellation, startWorker };
}

function staged(
  o: {
    cred?: Credential;
    localObservationDigest?: string;
    home?: string;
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
    /** Linux seams: the sandbox check, the connection's network namespace and the log. */
    sandboxCheck?: () => { ok: true } | { ok: false; reason: string };
    netns?: ConnectionNetns;
    containment?: HostContainment;
    log?: (line: string) => void;
  } = {},
) {
  let tick: () => Promise<void> = async () => {};
  const w = workers({ ...(o.cancelRejects && { cancelRejects: o.cancelRejects }) });
  // the owner allowed running approved calls outside the sandbox (the fixture's tasks do)
  const consent = new ConsentStore(state);
  if (!consent.exists()) {
    consent.initialize(false, false);
    if ((o.outside ?? "on") !== "off") consent.initialize(true, false);
  }
  const checks: MacSelfCheckInput[] = [];
  const verifications: { stageIn: string }[] = [];
  const environments: EnvironmentInputs[] = [];
  const device = createStagedDevice({
    // the sweep sees only this device's own host services, not other workers' process churn
    sweepHostLeftovers: scopedSweepHostLeftovers,
    cred: o.cred ?? credential(),
    ...(o.localObservationDigest && { localObservationDigest: o.localObservationDigest }),
    stateDir: state,
    home: o.home ?? root,
    tempBase: o.tempBase ?? join(root, "tmp"),
    backendDependencies: {
      now: () => 1,
      watch: (fn) => {
        tick = fn;
        return () => {};
      },
    },
    sandboxCheck: o.sandboxCheck ?? (() => ({ ok: true })),
    ...(o.netns && { netns: o.netns }),
    ...(o.containment && { containment: o.containment }),
    ...(o.log && { log: o.log }),
    platform: o.platform ?? "darwin",
    startWorker: w.startWorker,
    // host services start with this environment, never the login shell's
    hostLoginEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" }),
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
  const run = async (tag: string, bg: boolean, outside = true) => {
    await device.initialize();
    const rules = {
      ...baseline,
      writeRoots: [workspace],
      ...(outside && { outsideSandbox: true as const }),
    };
    return device.backend().command(
      {
        actor: { accountId: "a", conversationId: "r" },
        tag: commandTag(tag),
        rules,
        command: "fixture",
        timeoutMs: 10000,
        maxOutputBytes: 4,
      },
      bg,
      100_000,
      signal(),
    );
  };
  const startTask = (tag: string) => run(tag, true);
  const startExec = (tag: string) => run(tag, false);
  cleanups.push(() => {
    for (const f of w.finishers) f();
  });
  return {
    device,
    ...w,
    tick: () => tick(),
    checks,
    verifications,
    environments,
    startTask,
    startExec,
    run,
  };
}

describe("staged device parts (W3-M)", () => {
  it("canonicalizes a linked HOME without trusting a link in place of skills", async () => {
    const home = join(root, "alias");
    symlinkSync(root, home);
    const dir = join(home, ".capybara", "devices", "d");
    const s = staged({ home, cred: credential({ dir }) });
    await s.device.initialize();
    const skills = join(deviceDir, "skills");
    expect(s.device.roots.skills).toBe(skills);
    const backend = s.device.backend();
    const rules = { ...baseline, writeRoots: [skills] };
    const path = join(skills, "file");
    await backend.files(rules).writeFile(path, Buffer.from("content"), signal());
    expect(readFileSync(path, "utf8")).toBe("content");
    rmSync(skills, { recursive: true });
    symlinkSync(workspace, skills);
    await expect(
      backend.files(rules).writeFile(path, Buffer.from("denied"), signal()),
    ).rejects.toThrow();
  });
  it("verifies the installed runtime staging it in the state directory, and uses only the verified hash throughout the session", async () => {
    let hash = "a".repeat(64);
    const s = staged({ runtimeHash: () => hash });
    await s.device.initialize();
    expect(s.verifications).toEqual([{ stageIn: state }]);
    expect(s.checks.map((c) => c.runtimeHash)).toEqual(["a".repeat(64)]);
    hash = "e".repeat(64);
    await s.device.create(signal());
    expect(s.checks).toHaveLength(1);
    await s.startTask("op-1");
    expect(s.launched.at(-1)?.runtimeHash).toBe("a".repeat(64));
    // a restricted exec's HOME is the device's own sandbox home, next to its roots
    expect(s.launched.at(-1)?.sandboxHome).toBe(join(deviceDir, "home"));
    expect(s.checks[0]).toMatchObject({ stateDir: state, platform: "darwin" });
  });

  it("a transport reconnect cannot reopen a suspended instance", async () => {
    const s = staged();
    await s.device.initialize();
    await s.device.suspend(signal());
    await s.device.resumeAdmission();
    await expect(s.startTask("blocked")).rejects.toThrow(/draining/);
    expect(await s.device.resume(signal())).toEqual({ state: "resumed" });
    await s.startTask("live");
    await s.device.destroy(signal());
    expect(s.cancelled).toEqual([commandTag("live")]);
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
    await s.device.initialize();
    const running = s.run("scoped-1", false, false);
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

  it("a failed macOS self-check blocks sandboxed commands before launch", async () => {
    const s = staged({ selfCheck: "does not hold here" });
    await expect(s.run("sandboxed", false, false)).rejects.toThrow(/does not hold here/);
    expect(s.launched).toHaveLength(0);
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
  it("dispose releases resources and propagates unverified host exit", async () => {
    const netns = fakeNetns();
    const dispose = vi.fn(async () => {});
    const { device } = staged({ platform: "linux", netns, dispose });
    const close = vi.spyOn(device.containment as HostContainment, "dispose");
    vi.spyOn(device.services, "stopAll").mockRejectedValue(Error("Host exit unverified"));
    await expect(device.dispose()).rejects.toThrow(/unverified/);
    expect(close).toHaveBeenCalledOnce();
    expect(netns.calls.at(-1)).toBe("stop");
    expect(dispose).toHaveBeenCalledOnce();
  });
  it("Linux runs sandboxed commands in the connection's namespace with its overlay directory", async () => {
    const netns = fakeNetns();
    const s = staged({ platform: "linux", netns });
    await s.device.initialize();
    expect(s.checks).toEqual([]);
    const running = s.run("linux-1", false, false);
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
    expect(await s.run("linux-bg", true, false)).toHaveProperty("startedAt");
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
    await expect(s.run("disabled", false, false)).rejects.toThrow(/Linux 5.11/);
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
    await s.device.initialize();
    await s.device.create(signal());
    await s.device.services.ensure(
      {
        name: "tx.echo",
        entry: "main.js",
        args: [],
        files: { "main.js": new Uint8Array(Buffer.from("// echo")) },
      },
      "open",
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
      revision: 1,
      outsideSandbox: true,
      hostServices: false,
    });
    for (const key of ["ownerCeiling", "policy", "mode"]) expect(body).not.toHaveProperty(key);
    expect(body.roots.workspace).toBe(workspace);
    expect(() => parseDeviceFrame(body, "hello")).not.toThrow();
    // a consent file that cannot be trusted reports everything never
    writeFileSync(join(state, "ceiling.json"), "not json", { mode: 0o600 });
    expect((await s.device.report()).body.consent).toMatchObject({
      outsideSandbox: false,
      hostServices: false,
    });
  });

  it("an unreadable consent file reports closed consent under a fresh, stable epoch", async () => {
    const s = staged();
    const good = s.device.consentReport();
    writeFileSync(join(state, "ceiling.json"), "not json", { mode: 0o600 });
    const closed = s.device.consentReport();
    // a new epoch, so the kernel and device-local accept it as a new state, not "not newer"
    expect(closed).toEqual({
      epoch: expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/),
      revision: 1,
      outsideSandbox: false,
      hostServices: false,
    });
    expect(closed.epoch).not.toBe(good.epoch);
    // repeated reports while the file stays unreadable keep that epoch (no churn)
    expect(s.device.consentReport().epoch).toBe(closed.epoch);
    expect((await s.device.report()).body.consent.epoch).toBe(closed.epoch);
    // a readable file again reports its own epoch, which differs from the closed one
    rmSync(join(state, "ceiling.json"));
    s.device.consent.initialize(false, false);
    const again = s.device.consentReport();
    expect(again.epoch).not.toBe(closed.epoch);
    expect(again.hostServices).toBe(false);
  });

  it("the hello describes the machine without binding or capability data", async () => {
    const s = staged();
    const { envelope, body } = await s.device.report({ bootId: "boot-1" });
    expect(envelope.program).toMatchObject({ bootId: "boot-1" });
    expect(body).toMatchObject({ roots: { workspace } });
    for (const key of ["permissionSupport", "instanceGeneration", "runtimeIdentity"])
      expect(body).not.toHaveProperty(key);
    expect(() => parseDeviceFrame(body, "hello")).not.toThrow();
  });

  it("create returns roots after stopping owned commands", async () => {
    const s = staged();
    await s.device.initialize();
    expect(await s.device.create(signal())).toEqual({
      roots: {
        workspace,
        skills: join(deviceDir, "skills"),
        tmp: join(deviceDir, "tmp"),
      },
    });
    await s.device.initialize();
    await s.startTask("task-1");
    const running = s.startExec("exec-1");
    await vi.waitFor(() => expect(s.launched.length).toBe(2));
    await s.device.create(signal());
    expect(s.cancelled.sort()).toEqual([commandTag("exec-1"), commandTag("task-1")].sort());
    await expect(s.device.backend().status(commandTag("task-1"), signal())).resolves.toMatchObject({
      state: "exited",
    });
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
  const allowlist = "open" as const;

  it("a failed sandbox proof blocks a sandboxed service too", async () => {
    const s = staged({ selfCheck: "machine sandbox unavailable" });
    await s.device.initialize();
    await expect(s.device.services.ensure(echoSpec, "open", signal())).rejects.toThrow(
      /machine sandbox unavailable/,
    );
    expect(s.launched).toHaveLength(0);
  });
  it("create stops sandboxed services", async () => {
    const s = staged();
    await s.device.initialize();
    await s.device.create(signal());
    await s.device.services.ensure(echoSpec, allowlist, signal());
    expect(s.device.services.status("tx.echo").state).toBe("running");
    await s.device.create(signal());
    expect(s.device.services.status("tx.echo").state).toBe("stopped");
  });

  it("refuses disabled execution without a dialog, then accepts a local raise", async () => {
    const s = staged({ outside: "off" });
    await s.device.initialize();
    await expect(s.startExec("blocked")).rejects.toThrow(/disabled/);
    expect(s.launched).toHaveLength(0);
    s.device.consent.set("outsideSandbox", true);
    await s.startTask("raised");
    expect(s.launched).toHaveLength(1);
    await s.device.cancelOwners(signal());
  });
  it("lowers while work runs, confirms exact cancellation and replays the receipt", async () => {
    const s = staged();
    await s.startTask("native");
    await s.run("restricted", true, false);
    const { epoch, revision } = s.device.consent.read();
    const lower = { epoch, revision: revision + 1, outsideSandbox: false } as const;
    const receipt = await s.device.owner.lower?.(lower, signal());
    expect(receipt).toMatchObject(lower);
    expect(s.cancelled).toEqual([commandTag("native")]);
    expect(await s.device.owner.lower?.(lower, signal())).toEqual(receipt);
    await expect(s.startTask("late")).rejects.toThrow(/disabled/);
    s.device.consent.set("outsideSandbox", true);
    await s.startTask("fresh");
    expect(await s.device.owner.lower?.(lower, signal())).toEqual(receipt);
    expect(s.cancelled).toEqual([commandTag("native")]);
    await s.device.cancelOwners(signal());
  });
  it("observes a local off/on between disconnected watcher ticks without cancelling fresh work", async () => {
    const s = staged();
    await s.startTask("old");
    const store = s.device.consent;
    store.set("hostServices", true);
    await s.tick();
    expect(s.cancelled).toEqual([]);
    store.set("outsideSandbox", false);
    store.set("outsideSandbox", true);
    await s.startTask("new");
    await s.tick();
    expect(s.cancelled).toEqual([commandTag("old")]);
    await s.device.cancelOwners(signal());
  });
  it("refuses a reserved launch after off/on before the gate", async () => {
    const s = staged();
    await s.device.initialize();
    const store = s.device.consent;
    await expect(
      s.device.backend().command(
        {
          actor: { accountId: "a", conversationId: "r" },
          tag: commandTag("pending"),
          rules: { ...baseline, outsideSandbox: true },
          command: "fixture",
          timeoutMs: 10000,
          maxOutputBytes: 4,
        },
        true,
        10000,
        signal(),
        () => {
          store.set("outsideSandbox", false);
          store.set("outsideSandbox", true);
        },
      ),
    ).rejects.toThrow(/withdrawn/);
    expect(s.launched).toHaveLength(0);
  });
  it("keeps admitted work until explicit revocation without a grant timer", async () => {
    const s = staged();
    const tag = commandTag("untimed");
    await s.startTask("untimed");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 31 * 86400000);
      expect(s.cancelled).toEqual([]);
      await s.device.backend().kill([tag], signal());
      expect(s.cancelled).toEqual([tag]);
    } finally {
      vi.useRealTimers();
    }
  });
  describe("terminal cleanup", () => {
    it.each(["throw", "reject"])(
      "attempts command cleanup once after a service %s",
      async (failure) => {
        const { device } = staged();
        await device.initialize();
        const services = vi.spyOn(device.services, "stopAll").mockImplementation(() => {
          const error = Error("sandbox stop failed");
          if (failure === "throw") throw error;
          return Promise.reject(error);
        });
        const commands = vi.spyOn(device.backend().lifecycle, "stopOwned").mockResolvedValue([]);
        await expect(device.cancelOwners(signal())).rejects.toThrow("sandbox stop failed");
        expect(services).toHaveBeenCalledOnce();
        expect(commands).toHaveBeenCalledOnce();
        expect(commands).toHaveBeenCalledWith(expect.objectContaining({ backgroundOnly: false }));
      },
    );

    it("retains both failures when command cleanup throws and service cleanup rejects", async () => {
      const { device } = staged();
      await device.initialize();
      const sandbox = Error("sandbox failed");
      const command = Error("command failed");
      vi.spyOn(device.services, "stopAll").mockRejectedValue(sandbox);
      vi.spyOn(device.backend().lifecycle, "stopOwned").mockImplementation(() => {
        throw command;
      });
      await expect(device.cancelOwners(signal())).rejects.toMatchObject({
        errors: [sandbox, command],
      });
    });

    it("stops a backend initialized during a failing service stop", async () => {
      const { device } = staged();
      const commands = vi.fn(async () => []);
      vi.spyOn(device.services, "stopAll").mockImplementation(async () => {
        await device.initialize();
        vi.spyOn(device.backend().lifecycle, "stopOwned").mockImplementation(commands);
        throw Error("sandbox failed");
      });
      await expect(device.cancelOwners(signal())).rejects.toThrow("sandbox failed");
      expect(commands).toHaveBeenCalledOnce();
    });

    it("keeps admission closed until service cleanup settles after command failure", async () => {
      const { device } = staged();
      await device.initialize();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const life = device.backend().lifecycle;
      const resume = vi.spyOn(life, "endDrain");
      const commands = vi.spyOn(life, "stopOwned").mockRejectedValue(Error("command failed"));
      const services = vi.spyOn(device.services, "stopAll").mockReturnValue(held);
      const controller = new AbortController();
      const stopped = expect(device.cancelOwners(controller.signal)).rejects.toThrow(
        "command failed",
      );
      controller.abort();
      const resumed = device.resumeAdmission();
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(commands).toHaveBeenCalledOnce();
        expect(services).toHaveBeenCalledOnce();
        expect(resume).not.toHaveBeenCalled();
      } finally {
        release();
        await Promise.all([stopped, resumed]);
      }
      expect(resume).toHaveBeenCalledOnce();
    });

    it("waits for command cleanup after a service failure and preserves pending tags", async () => {
      const { device } = staged();
      await device.initialize();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(device.services, "stopAll").mockRejectedValue(Error("sandbox failed"));
      const commands = vi
        .spyOn(device.backend().lifecycle, "stopOwned")
        .mockImplementation(async () => {
          await held;
          return [{ tag: "pending-task", result: { outcome: "cancel-pending" as const } }];
        });
      let settled = false;
      const result = device
        .cancelOwners(signal())
        .catch((error: unknown) => String(error))
        .finally(() => {
          settled = true;
        });
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect.soft(commands).toHaveBeenCalledOnce();
        expect.soft(settled).toBe(false);
      } finally {
        release();
      }
      expect(await result).toContain("sandbox failed");
      expect(await result).toContain("pending-task");
    });
  });

  it("machine stop exact-stops every owned operation and admits nothing new", async () => {
    const s = staged();
    expect(await s.device.cancelOwners(signal())).toEqual([]);
    await s.device.initialize();
    await s.startTask("task-1");
    const running = s.startExec("exec-1");
    await vi.waitFor(() => expect(s.launched.length).toBe(2));
    const outcomes = await s.device.cancelOwners(signal());
    expect(outcomes.map((o) => o.result.outcome)).toEqual(["stopped", "stopped"]);
    expect(s.cancelled.sort()).toEqual([commandTag("exec-1"), commandTag("task-1")].sort());
    await running;
    await expect(s.startTask("task-2")).rejects.toBeInstanceOf(SandboxRuntimeError);
  });
});

describe("staged device parts: fix round", () => {
  it("a command retries a failed self-check after the retry interval", async () => {
    let clock = 0;
    const s = staged({ selfChecks: ["busy machine", null], clock: () => clock });
    await expect(s.run("busy", true, false)).rejects.toThrow(/busy machine/);
    expect(s.checks).toHaveLength(1);
    clock = 150;
    await expect(s.run("ready", true, false)).resolves.toHaveProperty("startedAt");
    expect(s.checks).toHaveLength(2);
  });
  it("dispose releases what construction acquired (M-5)", async () => {
    const dispose = vi.fn(async () => {});
    await staged({ dispose }).device.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

// These fixture daemons never fork. Keep every live row and any exit tied to a
// fixture leader, without letting an unrelated exit adopted by launchd veto it.
function scopeDaemonExits() {
  if (process.platform !== "darwin") return;
  const list = macOrphanProcesses.list;
  const snapshot = vi.spyOn(macOrphanProcesses, "list").mockImplementation(async (roots) => {
    const rows = await list(roots);
    if (!roots?.length) return rows;
    return rows.filter(
      (row) =>
        !row.exiting ||
        roots.some(
          (pid) => row.pid === pid || row.ppid === pid || row.pgid === pid || row.sid === pid,
        ),
    );
  });
  cleanups.push(() => snapshot.mockRestore());
}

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

  it.each([true, false])(
    "blocks an in-flight revival and late ensures through dispose (host=%s)",
    async (host) => {
      const { device } = staged();
      device.consent.set("hostServices", true);
      const svc = device.services;
      const ctx = svc["ctx"];
      const echo = echoLauncher();
      cleanups.push(() => echo.exitAll(0));
      vi.spyOn(ctx, "launcherOf").mockReturnValue(echo.launcher);
      const name = "test.echo";
      const ensure = () =>
        svc.ensure(
          {
            name,
            entry: "main.js",
            args: [],
            files: { "main.js": Buffer.from("// echo") },
            ...(host && { host }),
          },
          "open",
          signal(),
          host ? { placement: { placementId: "p", generation: 1 } } : {},
        );
      await ensure();
      vi.spyOn(ctx, "dial").mockImplementationOnce(async () => {
        echo.exitAll(0);
        await svc.exited(name);
        throw Object.assign(Error("gone"), { code: "ENOENT" });
      });
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const key = ctx.keyOf;
      const queued = vi.spyOn(ctx, "keyOf").mockImplementationOnce(async (...args) => {
        await gate;
        return key(...args);
      });
      const stream = svc.openStream({ service: name }, signal()).then(
        (s) => {
          s.destroy();
          return "opened";
        },
        () => "refused",
      );
      await vi.waitFor(() => expect(queued).toHaveBeenCalled());
      const stop = device.cancelOwners(signal(), true);
      release();
      await stop;
      const late = await ensure().then(
        () => "started",
        () => "refused",
      );
      await device.dispose();
      expect(await stream).toBe("refused");
      expect(late).toBe("refused");
      expect(echo.calls).toHaveLength(1);
      expect(svc.status(name).state).toBe("stopped");
    },
  );

  it.each([false, true])(
    "explains missing proof after real disposal without a cleanup failure (events=%s)",
    async (events) => {
      const cred = credential();
      writeCredential(state, cred);
      const { device } = staged({ cred });
      const machine = machineDirOfConnection(state);
      const pin = pinCredential(state) as CredentialPin;
      updateOperations(machine, "d", () => ({
        revision: 0,
        logout: { id: "l", pin, phase: "pending" },
      }));
      const store = new Placements(deviceDir);
      const service = "test.echo";
      store.install(service, { placementId: "p", generation: 1 }, "digest", "entry");
      store.reserve({ service, placementId: "p", treeId: "missing" });
      if (events) {
        const dir = join(deviceDir, "svc-host-events", "other.agent");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "0000000000000001"), "ended");
      }
      const err: string[] = [];
      const connectStaged = vi.fn(() => ({
        done: Promise.resolve(1),
        stop: () => {},
        drain: () => {},
      }));
      expect(
        await start({
          stateDir: state,
          env: {},
          proc: Object.assign(new EventEmitter(), { pid: 4800 }) as never,
          out: () => {},
          err: (l) => err.push(l),
          createStaged: () => device,
          connectStaged,
        }),
      ).toBe(1);
      expect(err.join(" ")).toContain("missing local stop receipt");
      expect(err.join(" ")).not.toContain("Cleanup failed");
      expect(connectStaged).toHaveBeenCalledTimes(events ? 1 : 0);
    },
  );

  it("preserves a running record when terminal service stop fails through real disposal", async () => {
    const cred = credential();
    writeCredential(state, cred);
    const { device } = staged({ cred });
    const echo = echoLauncher();
    cleanups.push(() => echo.exitAll(0));
    const ctx = device.services["ctx"];
    vi.spyOn(ctx, "launcherOf").mockReturnValue(echo.launcher);
    const name = "test.echo";
    await device.services.ensure(
      { name, entry: "main.js", args: [], files: { "main.js": Buffer.from("// echo") } },
      "open",
      signal(),
    );
    const proc = ctx.running.get(name)?.proc;
    if (!proc) throw Error("expected a running service");
    const stop = vi.spyOn(proc, "stop").mockRejectedValue(Error("fixture stop failed"));
    const errors: string[] = [];
    await start({
      stateDir: state,
      env: {},
      proc: Object.assign(new EventEmitter(), { pid: 4801 }) as never,
      out: () => {},
      err: (l) => errors.push(l),
      createStaged: () => device,
      connectStaged: () => ({
        done: device.cancelOwners(signal(), true).then(
          () => 0,
          () => 1,
        ),
        stop: () => {},
        drain: () => {},
      }),
    });
    expect(stop).toHaveBeenCalledOnce();
    expect(errors.join(" ")).toContain("fixture stop failed");
    expect(readOperations(machineDirOfConnection(state), "d")).toMatchObject({
      run: { state: "running" },
    });
  });

  it("checks for unfinished service work again at disposal", async () => {
    const { device } = staged();
    await device.cancelOwners(signal(), true);
    device.services["ctx"].starting.set("test.echo", new Promise(() => {}));
    await expect(device.dispose()).rejects.toThrow(/service/i);
  });

  it("rejects ordinary requests and stream opens while real stopAll is pending", async () => {
    const k = await kernel();
    const { device } = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(device, { bootId: null, err: () => {} });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "ready", "resume", { rules: baseline });
    await res(k, "ready");
    const request = vi.spyOn(device.services, "request");
    const open = vi.spyOn(device.services, "openStream");
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    void device.services["ctx"].serialize("test.echo", () => gate);
    conn.stop();
    try {
      k.send(0, {
        type: "req",
        id: "ordinary",
        deadlineMs: 5000,
        body: { op: "service.request", name: "test.echo", body: "e30=", timeoutMs: 1000 },
      });
      k.send(0, { type: "stream-open", streamId: "late", body: { service: "test.echo" } });
      k.send(0, {
        type: "req",
        id: "ack",
        deadlineMs: 5000,
        body: { op: "service.event.ack", name: "test.echo", seq: 1 },
      });
      expect(await res(k, "ack")).toMatchObject({ ok: true });
      expect(request).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(await res(k, "ordinary")).toMatchObject({ ok: false, error: { kind: "denied" } });
      expect(k.of("stream-opened")[0]).toMatchObject({ ok: false });
    } finally {
      release();
      await conn.done;
      await device.dispose();
    }
  });

  describe("staged observation bridge", () => {
    beforeEach(scopeDaemonExits);
    const name = "local-agents.agents";
    const daemon = (observe: boolean) =>
      Buffer.from(`
const net = require("node:net");
const fd = globalThis[Symbol.for("capybara.localObservationV1")];
if (${observe} ? fd !== 4 : fd !== undefined) throw Error("Unexpected private channel");
if (fd !== undefined) {
  const socket = new net.Socket({fd, readable: true, writable: true});
  socket.on("error", () => socket.destroy());
  let registered = false;
  let packet = Buffer.alloc(0);
  socket.on("data", data => {
    packet = Buffer.concat([packet, data]);
    if (packet.length < 4 || packet.length < 4 + packet.readUInt32BE()) return;
    if (!registered) {
      socket.write(packet);
      registered = true;
    } else {
      const {ask, reply} = JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8"));
      if (packet.subarray(4).toString("base64") !== ask) throw Error("Unexpected challenge");
      const body = Buffer.from(reply, "base64");
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.length);
      socket.write(Buffer.concat([header, body]));
    }
    packet = Buffer.alloc(0);
  });
}
net.createServer(() => {}).listen(process.env.${DEVICE_SERVICE_SOCKET_ENV});
process.on("SIGTERM", () => process.exit(0));
`);
    const digest = deviceServiceFilesDigest({ "main.cjs": daemon(true) });
    async function fixture(
      options: { disabled?: boolean; settleOnly?: boolean; legacy?: boolean } = {},
    ) {
      const k = await kernel();
      const cred = credential({ connectUrl: k.url, protocol: options.legacy ? 8 : 10 });
      writeCredential(state, cred);
      const { device } = staged({
        cred,
        ...(!options.disabled && { localObservationDigest: digest }),
      });
      device.consent.set("hostServices", true);
      let current = cred;
      const conn = connectStaged(device, {
        bootId: null,
        sleep: async () => {},
        err: () => {},
        credential: () => current,
        settleOnly: options.settleOnly === true,
      });
      // start() disposes host services on terminal exit, never on a mere socket loss.
      const ended = conn.done.finally(() => device.dispose());
      cleanups.push(() => {
        conn.stop();
        return ended;
      });
      const machineId = randomUUID();
      const hello = (n: number) => k.waitFor("hello", () => k.of("hello", n)[0]);
      const accept = async (n: number, agree: boolean) => {
        k.send(n, {
          type: "ready",
          connectionId: `c${n}`,
          machineId,
          maxFrameBytes: 69632,
          ...(agree && { localObservationV1: true }),
        });
        // An ordinary round trip fences the synchronous registration on ready.
        send(k, n, `resume-${n}`, "resume", { rules: baseline });
        expect(await res(k, `resume-${n}`)).toMatchObject({ ok: true });
      };
      const launch = async (observe: boolean) => {
        const placementId = randomUUID();
        const result = await device.services.ensure(
          {
            name,
            entry: "main.cjs",
            args: [join(state, "exchange.json")],
            files: { "main.cjs": daemon(observe) },
            host: true,
          },
          undefined,
          signal(),
          { placement: { generation: 1, placementId } },
        );
        expect(result.state).toBe("running");
        return placementId;
      };
      const replace = () => {
        current = { ...cred, credential: "replacement" };
        writeCredential(state, current);
      };
      // Change only the next dial, leaving the stored enrollment valid. This isolates
      // the reconnect guard from the independent credential check in DebtKeys.open.
      const changeDial = (field: "endpoint" | "protocol") => {
        if (field === "endpoint") current = { ...cred, connectUrl: `${k.url}?alternate` };
        else current = { ...cred, protocol: 8 };
      };
      return { k, device, ended, hello, accept, launch, replace, changeDial };
    }

    it("bridges a private host registration only on agreed sockets and stops on credential change", async () => {
      const { k, device, ended, hello, accept, launch, replace } = await fixture();
      expect((await hello(0)).body.features).toContain("localObservationV1");
      await accept(0, true);
      const placementId = await launch(true);
      const first = await k.waitFor("registration", () => k.binary[0]);
      expect(first.conn).toBe(0);
      const registration = decodeLocalObservationMachineFrame(first.frame, 8192);
      expect(registration).toMatchObject({
        type: "register",
        placementId,
        digest,
      });
      k.sockets[0]?.terminate();
      await hello(1);
      await accept(1, false);
      expect(k.binary).toEqual([first]);
      k.sockets[1]?.terminate();
      await hello(2);
      expect(k.binary).toEqual([first]);
      await accept(2, true);
      expect(k.binary).toEqual([first, { ...first, conn: 2 }]);
      const { incarnation, generation } = registration;
      const challenge = randomUUID();
      const treeId = randomUUID();
      const ask = encodeLocalObservationKernelFrame(
        {
          type: "challenge",
          incarnation,
          generation,
          challenge,
          index: 0,
          total: 1,
          treeIds: [treeId],
        },
        8192,
      );
      const reply = encodeLocalObservationMachineFrame(
        {
          type: "report",
          incarnation,
          generation,
          challenge,
          seq: 1,
          rows: [{ treeId, state: "idle" }],
        },
        8192,
      );
      // The fixture receives one exact SDK challenge and returns the prepared SDK bytes.
      writeFileSync(
        join(state, "exchange.json"),
        JSON.stringify({
          ask: Buffer.from(ask).toString("base64"),
          reply: Buffer.from(reply).toString("base64"),
        }),
      );
      k.sockets[2]?.send(ask);
      expect(await k.waitFor("host response", () => k.binary[2])).toEqual({
        conn: 2,
        frame: Buffer.from(reply),
      });
      replace();
      k.sockets[2]?.terminate();
      expect(await ended).toBe(1);
      expect(k.sockets).toHaveLength(3);
      expect(device.services.status(name).state).toBe("stopped");
    });

    it.each(["endpoint", "protocol"] as const)(
      "does not offer the active broker when only the reconnect %s changes",
      async (field) => {
        const { k, hello, accept, launch, changeDial } = await fixture();
        expect((await hello(0)).body.features).toContain("localObservationV1");
        await accept(0, true);
        await launch(true);
        await k.waitFor("registration", () => k.binary[0]);
        changeDial(field);
        k.sockets[0]?.terminate();
        expect((await hello(1)).body.features).not.toContain("localObservationV1");
        await accept(1, true);
        expect(k.binary.filter((f) => f.conn === 1)).toEqual([]);
      },
    );

    it("does not offer a former enrollment if the stored credential changes during reporting", async () => {
      const { k, device, hello, accept, launch, replace } = await fixture();
      await hello(0);
      await accept(0, true);
      await launch(true);
      await k.waitFor("registration", () => k.binary[0]);
      const report = device.report.bind(device);
      vi.spyOn(device, "report").mockImplementationOnce(async (options) => {
        const frame = await report(options);
        replace();
        return frame;
      });
      k.sockets[0]?.terminate();
      expect((await hello(1)).body.features).not.toContain("localObservationV1");
      await accept(1, true);
      expect(k.binary.filter((f) => f.conn === 1)).toEqual([]);
    });

    it("withdraws after owner revocation and never reoffers to the next socket", async () => {
      const { k, device, hello, accept, launch } = await fixture();
      await hello(0);
      await accept(0, true);
      await launch(true);
      await k.waitFor("registration", () => k.binary[0]);
      device.consent.set("hostServices", false);
      await device.services.stopRevokedHostServices();
      expect(device.services.status(name).state).toBe("stopped");
      k.sockets[0]?.terminate();
      expect((await hello(1)).body.features).not.toContain("localObservationV1");
      await accept(1, false);
      expect(k.binary.filter((f) => f.conn === 1)).toEqual([]);
    });

    it.each([{ settleOnly: true }, { legacy: true }])(
      "keeps settlement outside observation %o",
      async (options) => {
        const { hello } = await fixture(options);
        expect((await hello(0)).body.features).not.toContain("localObservationV1");
      },
    );

    it.each([true, false])(
      "keeps older host files on the original descriptors (disabled=%s)",
      async (disabled) => {
        const { k, hello, accept, launch } = await fixture({ disabled });
        expect((await hello(0)).body.features.includes("localObservationV1")).toBe(!disabled);
        await accept(0, !disabled);
        await launch(false);
        expect(k.binary).toEqual([]);
      },
    );
  });

  it("admits a keyless device with the authenticated machine ID and no automatic settlement", async () => {
    const k = await kernel();
    const cred = credential({ connectUrl: k.url });
    const machineId = randomUUID();
    writeCredential(state, cred);
    const boot = currentBootId();
    new DebtKeys(state, cred).open(boot)?.ready(machineId);
    writeFileSync(currentKeyFile(), "invalid sensitive content");
    const log = vi.fn();
    const next = staged({ cred, log });
    const conn = connectStaged(next.device, { err: () => {} });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    const hello = await k.waitFor("hello", () => k.of("hello")[0]);
    expect(hello.program.debtCommitment).toBeUndefined();
    expect(hello.program.debtOrigins).toBeUndefined();
    expect(hello.program.bootId).toBe(boot?.toLowerCase());
    k.send(0, { type: "ready", connectionId: "c0", machineId, maxFrameBytes: 69632 });
    await vi.waitFor(() => expect(next.device.debtKeys?.machineId()).toBe(machineId));
    expect(log.mock.calls.filter(([line]) => line.includes("Automatic settlement"))).toEqual([
      ["Device continuity key unavailable. Automatic settlement is disabled."],
    ]);
  });

  it("signs only ordered prior enrollment exits over the new connection and erases on final confirmation", async () => {
    const k = await kernel();
    const old = credential({ connectUrl: k.url });
    const boot = currentBootId();
    if (!boot) throw Error("Missing boot");
    const machineId = randomUUID(),
      newMachineId = randomUUID();
    writeCredential(state, old);
    const first = staged({ cred: old });
    const hello = first.device.debtKeys?.open(boot);
    if (!hello?.program.debtCommitment) throw Error("Missing commitment");
    hello.ready(machineId);
    const earlier = vi.spyOn(bootIdentity, "currentBootId").mockReturnValue(randomUUID());
    try {
      const previous = first.startExec("previous-boot");
      await vi.waitFor(() => expect(first.launched).toHaveLength(1));
      first.finishers[0]?.();
      await previous;
    } finally {
      earlier.mockRestore();
    }
    const finished = first.startExec("owed");
    await vi.waitFor(() => expect(first.launched).toHaveLength(2));
    first.finishers[1]?.();
    await finished;
    await first.device.dispose();
    const placement = { service: "ext.agents", placementId: "placement" };
    const tree = { ...placement, treeId: "tree" };
    const ledger = new Placements(deviceDir);
    ledger.install(
      placement.service,
      { placementId: placement.placementId, generation: 1 },
      "d",
      "entry",
      machineId,
    );
    const token = "11".repeat(16);
    ledger.begin(placement.service, placement.placementId, token);
    ledger.reserve(tree);
    ledger.fence(tree);
    ledger.settled(tree);
    ledger.confirmExit(placement.service, token);
    rmSync(join(state, "credential.json"));
    const cred = { ...old, credential: "cap_dev_b" };
    writeCredential(state, cred);
    const next = staged({ cred });
    const conn = connectStaged(next.device, { err: () => {} });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    const raw = await k.waitFor("hello", () => k.of("hello")[0]);
    expect(raw.program.debtOrigins).toEqual([machineId]);
    expect(raw.program.debtCommitment).not.toBe(hello.program.debtCommitment);
    const command = { tag: commandTag("owed") };
    const frame = {
      type: "debt.settle" as const,
      attempt: randomUUID(),
      machineId,
      newMachineId,
      bootId: boot,
      currentBootId: boot.toLowerCase(),
      work: [
        { tag: commandTag("missing") },
        { tag: commandTag("previous-boot") },
        tree,
        { ...tree, treeId: "unseen" },
        command,
        placement,
      ],
    };
    k.send(0, frame);
    const receipt = await k.waitFor("receipt", () => k.of("debt.settled")[0]);
    expect(receipt).toMatchObject({ ok: true, mode: "exact", work: [tree, command, placement] });
    const pub = createPublicKey({
      key: {
        kty: "OKP",
        crv: "Ed25519",
        x: Buffer.from(hello.program.debtCommitment, "hex").toString("base64url"),
      },
      format: "jwk",
    });
    expect(
      verify(null, debtProofBytes(frame, receipt), pub, Buffer.from(receipt.proof, "hex")),
    ).toBe(true);
    expect(ledger.read(placement.service)?.stopped).toEqual(["tree"]);
    k.send(0, frame);
    expect(await k.waitFor("duplicate", () => k.of("debt.settled")[1])).toMatchObject({
      ok: false,
    });
    k.send(0, { type: "debt.complete", attempt: frame.attempt, machineId, newMachineId });
    k.send(0, { type: "ready", connectionId: "c0", machineId: newMachineId, maxFrameBytes: 69632 });
    await vi.waitFor(() => expect(next.device.debtKeys?.machineId()).toBe(newMachineId));
    expect(new DebtKeys(state, cred).open(boot)?.program.debtOrigins).toBeUndefined();
  });

  it("sends x-capybara-device-protocol capybara-device/10", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    await k.waitFor("hello", () => k.of("hello")[0]);
    expect(k.headers[0]?.["x-capybara-device-protocol"]).toBe("capybara-device/10");
    expect(k.headers[0]?.["x-capybara-device-protocol"]).toBe(DEVICE_DIAL_IN_PROTOCOL);
    expect(k.headers[0]?.authorization).toBe("Bearer cap_dev_a");
  });

  it.each(["verified", "missing", "replaced", "reboot", "reboot-replaced", "partial"] as const)(
    "settles before ready only with original evidence (%s)",
    async (kind) => {
      const k = await kernel();
      const cred = credential({ protocol: 8, connectUrl: k.url });
      writeCredential(
        state,
        kind.endsWith("replaced") ? { ...cred, credential: "replacement" } : cred,
      );
      if (kind === "verified" || kind === "partial" || kind === "replaced") legacyJournal(state);
      // The legacy journal names a synthetic, absent leader. Do not require
      // stable session IDs for unrelated Darwin processes across reconnects.
      if (process.platform === "darwin") {
        const snapshot = vi
          .spyOn(macOrphanProcesses, "list")
          .mockImplementation(async () => macFixtureProcesses());
        cleanups.push(() => snapshot.mockRestore());
      }
      const lines: string[] = [];
      const s = staged({ cred, platform: process.platform, log: (line) => lines.push(line) });
      // /8 work never settles on its own boot (LEGACY_RESTART_PENDING): only after a reboot
      const states: { connection: string; reason?: string }[] = [];
      const conn = connectStaged(s.device, {
        err: () => {},
        sleep: async () => {},
        onState: (st) => states.push(st),
      });
      cleanups.push(() => {
        conn.stop();
        return conn.done;
      });
      await k.waitFor("hello", () => k.of("hello")[0]);
      const frame = { type: "settle", challenge: randomUUID(), ...proof() };
      const actualBoot = frame.evidence.bootId;
      if (kind.startsWith("reboot")) frame.evidence = { bootId: randomUUID(), operationIds: [] };
      if (kind === "partial") frame.evidence.operationIds.push("absent");
      k.send(0, frame);
      const receipt = await k.waitFor("receipt", () => k.of("settled")[0]);
      expect(receipt).toEqual({
        challenge: frame.challenge,
        fence: frame.fence,
        type: "settled",
        ...(kind === "reboot" ? { ok: true, proof: "reboot", bootId: actualBoot } : { ok: false }),
      });
      const owed = kind === "verified" || kind === "partial";
      expect(lines.filter((l) => l === LEGACY_RESTART_PENDING)).toHaveLength(owed ? 1 : 0);
      if (kind === "verified") {
        // the kernel refuses ready: status shows the restart advice, not the bare close
        k.sockets[0]?.close(1011, "Legacy settlement unconfirmed; reconnect");
        await k.waitFor("restart reason", () =>
          states.find((st) => st.reason === LEGACY_RESTART_PENDING),
        );
        await k.waitFor("fresh hello", () => k.of("hello", 1)[0]);
        const retry = { ...frame, challenge: randomUUID(), fence: randomUUID() };
        k.send(1, retry);
        expect(await k.waitFor("fresh receipt", () => k.of("settled", 1)[0])).toMatchObject({
          ok: false,
        });
        // logged once per process, not at every reconnect
        expect(lines.filter((l) => l === LEGACY_RESTART_PENDING)).toHaveLength(1);
        // other closes keep their bare reason, the advice pending or not
        for (const [i, code, why] of [
          [1, 1011, "internal error"],
          [2, 1001, "going away"],
        ] as const) {
          k.sockets[i]?.close(code, why);
          const bare = `The connection closed (${code} ${why}).`;
          await k.waitFor(`bare reason ${code}`, () => states.find((st) => st.reason === bare));
          await k.waitFor("next hello", () => k.of("hello", i + 1)[0]);
          k.send(i + 1, { ...frame, challenge: randomUUID(), fence: randomUUID() });
          await k.waitFor("next receipt", () => k.of("settled", i + 1)[0]);
        }
        expect(states.filter((st) => st.reason === LEGACY_RESTART_PENDING)).toHaveLength(1);
      }
      if (kind === "partial" || kind === "reboot") {
        k.sockets[0]?.terminate();
        await k.waitFor("fresh hello", () => k.of("hello", 1)[0]);
        const retry = { ...frame, challenge: randomUUID() };
        if (kind === "partial") {
          retry.fence = randomUUID();
          retry.evidence = { bootId: actualBoot, operationIds: ["absent"] };
        }
        k.send(1, retry);
        expect(await k.waitFor("fresh receipt", () => k.of("settled", 1)[0])).toEqual({
          type: "settled",
          fence: retry.fence,
          challenge: retry.challenge,
          ...(kind === "reboot"
            ? { ok: true, proof: "reboot", bootId: actualBoot }
            : { ok: false }),
        });
      }
      expect(s.launched).toEqual([]);
    },
  );
  it("echoes ordinary pings and runs an owner command without a network lease proof", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    const socket = k.sockets[0];
    if (!socket) throw Error("Missing socket");
    const ping = async (payload: string) => {
      const pong = once(socket, "pong");
      socket.ping(payload);
      expect(String((await pong)[0])).toBe(payload);
    };
    await ping("ordinary");
    const id = "untimed";
    send(k, 0, id, "exec", {
      tag: commandTag("untimed"),
      actor: { accountId: "a", conversationId: "r" },
      authoritySource: "once",
      rules: { ...baseline, outsideSandbox: true },
      command: "fixture",
      timeoutMs: 10000,
      maxOutputBytes: 10,
    });
    await vi.waitFor(() => expect(s.launched).toHaveLength(1));
    s.finishers[0]?.();
    expect(await k.answer(id)).toMatchObject({ ok: true });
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
      protocol: "capybara-device/10",
      // this process's run: every connection it makes names the same one
      programRunId: PROGRAM_RUN_ID,
      program: {
        version: "9.9.9",
        containment: "process-group",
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
    expect(body).not.toHaveProperty("instanceGeneration");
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
    send(k, 1, "c1", "create", { limits: LIMITS, rules: baseline });
    expect(await res(k, "c1")).toMatchObject({ ok: true });
  });

  it("a hello, then resume and create over the socket", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    const hello = await k.waitFor("hello", () => k.of("hello")[0]);
    expect(hello).toMatchObject({
      body: { roots: { workspace } },
      transport: { maxFrameBytes: 69632 },
    });
    ready(k, 0);
    send(k, 0, "b1", "resume", { rules: baseline });
    expect(await res(k, "b1")).toMatchObject({ ok: true, result: { state: "resumed" } });
    send(k, 0, "c1", "create", { limits: LIMITS, rules: baseline });
    expect(await res(k, "c1")).toMatchObject({
      ok: true,
      result: { roots: { workspace } },
    });
  });

  it.runIf(process.platform === "linux")(
    "reports a live containment downgrade only once",
    async () => {
      const k = await kernel();
      const containment = new HostContainment("linux", {
        attach: (kind) => ({ kind, path: "probe", inode: "1", device: "1" }),
        empty: () => true,
        release: () => {},
      });
      const s = staged({ platform: "linux", containment, cred: credential({ connectUrl: k.url }) });
      const conn = connectStaged(s.device, { err: () => {}, bootId: null, consentPollMs: 10 });
      cleanups.push(() => {
        conn.stop();
        return conn.done;
      });
      const hello = await k.waitFor("hello", () => k.of("hello")[0]);
      expect(hello.program.containment).toBe("cgroup");
      ready(k, 0);
      s.device.consent.set("hostServices", true);
      await k.waitFor("consent", () => k.of("event")[0]);
      containment.downgrade();
      containment.downgrade();
      const event = await k.waitFor("containment", () => k.of("event")[1]);
      expect(parseDeviceFrame(event.body, "event")).toEqual({
        type: "containment",
        containment: "process-group",
      });
      expect((await s.device.report()).envelope.program.containment).toBe("process-group");
    },
  );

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
    s.device.consent.set("hostServices", true);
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
    rmSync(join(state, "ceiling.json"));
    const next = await k.waitFor("second event", () => k.of("event")[1]);
    expect(next.body.consent.epoch).not.toBe(hello.body.consent.epoch);
  });

  it("reports local consent without key enrollment fields", async () => {
    const s = staged();
    await s.device.initialize();
    const { body } = await s.device.report();
    expect(body).toHaveProperty("consent");
    expect(body).not.toHaveProperty("keys");
    expect(body).not.toHaveProperty("keysRevision");
  });

  it.each([false, true])(
    "stops hosts once and waits for event ACK (lost first ACK %s)",
    async (lost) => {
      const k = await kernel();
      const { device } = staged({ cred: credential({ connectUrl: k.url }) });
      const name = "ext.agent";
      const events = (device.services as unknown as { hostEvents: HostServiceEvents }).hostEvents;
      const path = join(root, "event.sock");
      const server = await events.listen(name, path);
      const writer = createConnection(path);
      await once(writer, "connect");
      const conn = connectStaged(device, { bootId: null, err: () => {} });
      const ended = conn.done.finally(() => device.dispose());
      cleanups.push(async () => {
        writer.destroy();
        server.close();
        conn.stop();
        await ended;
      });
      await k.waitFor("hello", () => k.of("hello")[0]);
      ready(k, 0);
      send(k, 0, "ready", "resume", { rules: baseline });
      await res(k, "ready");
      const stop = vi
        .spyOn(device.services, "stopAll")
        .mockImplementation(async ({ includeHost }) => {
          if (!includeHost) return;
          writer.end(encodeServiceEventFrame({ seq: 88, body: Buffer.from("turn ended") }));
          server.close();
        });
      conn.stop();
      conn.stop();
      const message = await Promise.race([
        k.waitFor("final event", () => k.of("event")[0]?.body),
        conn.done.then(() => undefined),
      ]);
      expect(message).toMatchObject({ op: "service.event", name, seq: 1 });
      send(k, 0, "blocked", "create", { limits: LIMITS, rules: baseline });
      expect(await res(k, "blocked")).toMatchObject({ ok: false });
      if (lost) {
        k.sockets[0]?.terminate();
        await ended;
        const restarted = staged({ cred: credential({ connectUrl: k.url }) }).device;
        const retry = connectStaged(restarted, { bootId: null, settleOnly: true, err: () => {} });
        cleanups.push(async () => {
          retry.stop();
          await retry.done;
          await restarted.dispose();
        });
        await k.waitFor("second hello", () => k.of("hello", 1)[0]);
        ready(k, 1);
        const replay = await k.waitFor("same event", () => k.of("event", 1)[0]?.body);
        expect(replay).toEqual(message);
      }
      k.send(lost ? 1 : 0, {
        type: "req",
        id: "ack",
        deadlineMs: 5000,
        body: { op: "service.event.ack", name, seq: 1 },
      });
      if (lost) expect(await res(k, "ack")).toMatchObject({ ok: true });
      expect(await ended).toBe(0);
      expect(readdirSync(join(deviceDir, "svc-host-events", name))).toEqual([".seq"]);
      expect(stop.mock.calls.filter(([o]) => o.includeHost)).toHaveLength(1);
    },
  );

  it("terminal cleanup reports failure once and a deliberate stop still exits zero", async () => {
    const k = await kernel();
    const { device } = staged({ cred: credential({ connectUrl: k.url }) });
    const errors: string[] = [];
    const conn = connectStaged(device, { err: (line) => errors.push(line), bootId: null });
    await k.waitFor("hello", () => k.of("hello")[0]);
    const cancel = vi.spyOn(device, "cancelOwners").mockRejectedValue(Error("sandbox failed"));
    conn.stop();
    conn.stop();
    expect(await conn.done).toBe(0);
    expect(cancel).toHaveBeenCalledOnce();
    expect(errors.filter((line) => line.includes("sandbox failed"))).toHaveLength(1);
  });

  it("a kernel stop frame (drain) refuses new work, waits for the owned work and exits 0", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "b1", "resume", { rules: baseline });
    await res(k, "b1");
    await s.startTask("task-1");
    k.send(0, { type: "stop", reason: "drain" });
    send(k, 0, "c1", "create", { limits: LIMITS, rules: baseline });
    expect(await res(k, "c1")).toMatchObject({ ok: false, error: { kind: "denied" } });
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
      send(k, 0, "b1", "resume", { rules: baseline });
      await res(k, "b1");
      await s.startTask("task-1");
      k.send(0, { type: "stop", reason: "stop" });
      expect(await s.firstCancellation).toBe(commandTag("task-1"));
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
    k.send(0, {
      type: "req",
      id: "r1",
      op: "create",
      args: { limits: LIMITS, rules: baseline },
      deadlineMs: 5000,
    });
    expect(await closed).toBe(4400);
    expect(k.of("res")).toEqual([]);
  });

  it("an answer produced while disconnected waits the credential's grace and reaches the next socket (B-3, B-4)", async () => {
    const k = await kernel();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const spy = vi.spyOn(s.device, "resume").mockImplementation(async () => {
      await held;
      return { state: "resumed" };
    });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null, sleep: async () => {} });
    cleanups.push(() => {
      conn.stop();
      return conn.done;
    });
    await k.waitFor("hello", () => k.of("hello", 0)[0]);
    ready(k, 0);
    send(k, 0, "b1", "resume", { rules: baseline });
    await vi.waitFor(() => expect(spy.mock.calls.length).toBe(1));
    // the socket drops during resume; the answer is held for the next socket
    k.sockets[0]?.terminate();
    await k.waitFor("second hello", () => k.of("hello", 1)[0]);
    release();
    const state = s.device.states.for(credential({ connectUrl: k.url }));
    await vi.waitFor(() => expect(state.pending.has("b1")).toBe(true));
    expect(state.graceMs).toBe(120_000);
    ready(k, 1);
    expect(await res(k, "b1")).toMatchObject({ ok: true, result: { state: "resumed" } });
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
    send(k, 0, "b1", "resume", { rules: baseline });
    await res(k, "b1");
    await s.startTask("task-1");
    k.send(0, { type: "stop", reason: "stop" });
    expect(await s.firstCancellation).toBe(commandTag("task-1"));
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
    await expect(s.startTask("task-2")).resolves.toMatchObject({ startedAt: expect.any(String) });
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
    send(k, 0, "b1", "resume", { rules: baseline });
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
    // Command cleanup does not wait for the held service stop. Admission still does.
    try {
      await vi.waitFor(() => expect(s.cancelled).toEqual([commandTag("task-1")]));
      expect(k.sockets).toHaveLength(1);
    } finally {
      release();
    }
    await k.waitFor("second hello", () => k.of("hello", 1)[0]);
    ready(k, 1);
    // the stop's drain ended after the stop settled: new work is admitted
    await expect(s.startTask("task-2")).resolves.toMatchObject({ startedAt: expect.any(String) });
    for (const f of s.finishers) f();
    conn.stop();
    expect(await conn.done).toBe(0);
  });

  it("suspend exact-stops the owned work and leaves the connection open", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const errs: string[] = [];
    const conn = connectStaged(s.device, { err: (l) => errs.push(l), bootId: null });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "b1", "resume", { rules: baseline });
    await res(k, "b1");
    await s.startTask("task-1");
    send(k, 0, "s1", "suspend", {});
    expect(await res(k, "s1")).toMatchObject({ ok: true, result: null });
    expect(s.cancelled).toEqual([commandTag("task-1")]);
    conn.stop();
    await conn.done;
  });

  it("drain waits for the owned work, then ends with 0", async () => {
    const k = await kernel();
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "b1", "resume", { rules: baseline });
    await res(k, "b1");
    await s.startTask("task-1");
    let ended = false;
    void conn.done.then(() => {
      ended = true;
    });
    conn.drain();
    // new admissions are refused while the task runs
    send(k, 0, "c1", "create", { limits: LIMITS, rules: baseline });
    expect(await res(k, "c1")).toMatchObject({ ok: false, error: { kind: "denied" } });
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
    send(k, 0, "b1", "resume", { rules: baseline });
    await res(k, "b1");
    await s.startTask("task-1");
    conn.stop();
    expect(await conn.done).toBe(0);
    expect(s.cancelled).toEqual([commandTag("task-1")]);
  });

  it("a changed credential discards the old state, stops its work and exits 1", async () => {
    const k = await kernel();
    const cred = credential({ connectUrl: k.url });
    let current = cred;
    const s = staged({ cred });
    const errs: string[] = [];
    const conn = connectStaged(s.device, {
      err: (l) => errs.push(l),
      bootId: null,
      sleep: async () => {},
      credential: () => current,
    });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "b1", "resume", { rules: baseline });
    await res(k, "b1");
    await s.startTask("task-1");
    const old = s.device.states.for(cred);
    current = { ...cred, credential: "cap_dev_b" };
    k.sockets[0]?.terminate();
    expect(await conn.done).toBe(1);
    expect(old.discarded).toBe(true);
    expect(s.cancelled).toEqual([commandTag("task-1")]);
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
      send(k, 0, "b1", "resume", { rules: baseline });
      await res(k, "b1");
      await s.startTask("task-1");
      const running = s.startExec("exec-1");
      await vi.waitFor(() => expect(s.launched.length).toBe(2));
      if (ending === "401") {
        k.rejectWith = 401;
        k.sockets[0]?.terminate();
      } else k.sockets[0]?.close(4003, "revoked");
      expect(await conn.done).toBe(0);
      expect(s.cancelled.sort()).toEqual([commandTag("exec-1"), commandTag("task-1")].sort());
      await running;
    });
  }

  // A 426 names the protocol the deployment serves this device with: an older deployment is to
  // be upgraded, not this program.
  for (const [kernelProtocol, expected] of [
    ["capybara-device/10", OUTDATED_MESSAGE],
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
                message: `This device is served with ${kernelProtocol}, not capybara-device/10.`,
              },
            };
      const s = staged({ cred: credential({ connectUrl: k.url }) });
      const errs: string[] = [];
      const conn = connectStaged(s.device, { err: (l) => errs.push(l), bootId: null });
      expect(await conn.done).toBe(1);
      expect(errs).toContain(expected);
    });
  }

  // Only the deployment's own refusal of this credential is evidence it was revoked: a 401 naming
  // `device.credential_invalid`, or a 4003 close after it admitted the credential.
  for (const [what, status, body, expected] of [
    [
      "a 401 naming the invalid credential",
      401,
      { error: { code: "device.credential_invalid", message: "revoked" } },
      "credential_invalid",
    ],
    ["a bare 401", 401, undefined, undefined],
    ["a 401 with another code", 401, { error: { code: "auth.required", message: "x" } }, undefined],
    [
      "a 403 naming the invalid credential",
      403,
      { error: { code: "device.credential_invalid", message: "x" } },
      undefined,
    ],
  ] as const) {
    it(`${what} is ${expected === undefined ? "not " : ""}revocation evidence`, async () => {
      const k = await kernel();
      k.rejectWith = status;
      k.rejectBody = body;
      const s = staged({ cred: credential({ connectUrl: k.url }) });
      const seen: string[] = [];
      const conn = connectStaged(s.device, {
        err: () => {},
        bootId: null,
        sleep: async () => {},
        onRevoked: (why) => seen.push(why),
      });
      if (status === 403) {
        // a 403 reconnects: stop it once it was refused
        await vi.waitFor(() => expect(k.headers.length).toBeGreaterThan(0));
        conn.stop();
      }
      await conn.done;
      expect(seen).toEqual(expected === undefined ? [] : [expected]);
    });
  }

  for (const [reason, expected] of [
    ["the machine was disconnected", "revoked"],
    ["the device was deleted", "deleted"],
  ] as const)
    it(`a 4003 close (${reason}) is revocation evidence`, async () => {
      const k = await kernel();
      const s = staged({ cred: credential({ connectUrl: k.url }) });
      const seen: string[] = [];
      const conn = connectStaged(s.device, {
        err: () => {},
        bootId: null,
        onRevoked: (why) => seen.push(why),
      });
      await k.waitFor("hello", () => k.of("hello")[0]);
      k.sockets[0]?.close(4003, reason);
      expect(await conn.done).toBe(0);
      expect(seen).toEqual([expected]);
    });

  it("a refusal is evidence only from an https or loopback deployment", () => {
    expect(refusalTrusted("wss://capy.example/device/connect")).toBe(true);
    expect(refusalTrusted("ws://127.0.0.1:8080/device/connect")).toBe(true);
    expect(refusalTrusted("ws://[::1]:8080/device/connect")).toBe(true);
    expect(refusalTrusted("ws://localhost:8080/device/connect")).toBe(true);
    expect(refusalTrusted("ws://10.8.0.2:8080/device/connect")).toBe(false);
    expect(refusalTrusted("ws://capy.example/device/connect")).toBe(false);
    expect(refusalTrusted("not a url")).toBe(false);
  });

  it("reads the kernel's own 426 sentence: plugin names and the install hint never match first", () => {
    const body = (expected: string) =>
      JSON.stringify({
        error: {
          code: "device.program_outdated",
          message: `This device is served by device-local2, which speaks ${expected}; this program speaks capybara-device/10. Update the program on the machine to the release that speaks this protocol (for capybara-device: npm install -g @capybara-hq/device), then start it again.`,
        },
      });
    expect(outdatedMessage(body("capybara-device/4"))).toBe(
      deploymentOutdatedMessage("capybara-device/4"),
    );
    expect(outdatedMessage(body("capybara-device/10"))).toBe(OUTDATED_MESSAGE);
  });

  it("suspend refuses to report success while a cancellation remains unsettled", async () => {
    const k = await kernel();
    let rejects = false;
    const s = staged({ cred: credential({ connectUrl: k.url }), cancelRejects: () => rejects });
    const errs: string[] = [];
    const conn = connectStaged(s.device, { err: (l) => errs.push(l), bootId: null });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "b1", "resume", { rules: baseline });
    await res(k, "b1");
    await s.startTask("task-1");
    rejects = true;
    send(k, 0, "s1", "suspend", {});
    expect(await res(k, "s1")).toMatchObject({ ok: false });
    rejects = false;
    conn.stop();
    await conn.done;
  });

  it("stop logs what is still stopping when cancellations do not settle (I-2)", async () => {
    const k = await kernel();
    let rejects = false;
    const s = staged({ cred: credential({ connectUrl: k.url }), cancelRejects: () => rejects });
    const errs: string[] = [];
    const conn = connectStaged(s.device, { err: (l) => errs.push(l), bootId: null });
    await k.waitFor("hello", () => k.of("hello")[0]);
    ready(k, 0);
    send(k, 0, "b1", "resume", { rules: baseline });
    await res(k, "b1");
    await s.startTask("task-1");
    rejects = true;
    conn.stop();
    expect(await conn.done).toBe(0);
    expect(errs.some((l) => l.includes("still stopping") && l.includes(commandTag("task-1")))).toBe(
      true,
    );
    rejects = false;
  });

  it("drain waits until the held answers reached a socket (M-3)", async () => {
    const k = await kernel();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const s = staged({ cred: credential({ connectUrl: k.url }) });
    const spy = vi.spyOn(s.device, "resume").mockImplementation(async () => {
      await held;
      return { state: "resumed" };
    });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null, sleep: async () => {} });
    await k.waitFor("hello", () => k.of("hello", 0)[0]);
    ready(k, 0);
    send(k, 0, "b1", "resume", { rules: baseline });
    await vi.waitFor(() => expect(spy.mock.calls.length).toBe(1));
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
    });
    const spy = vi.spyOn(s.device, "resume").mockImplementation(async () => {
      await held;
      return { state: "resumed" };
    });
    const conn = connectStaged(s.device, { err: () => {}, bootId: null });
    await k.waitFor("hello", () => k.of("hello", 0)[0]);
    ready(k, 0);
    send(k, 0, "b1", "resume", { rules: baseline });
    await vi.waitFor(() => expect(spy.mock.calls.length).toBe(1));
    // no reconnect succeeds from here on
    k.rejectWith = 503;
    k.sockets[0]?.terminate();
    await vi.waitFor(() => expect(k.sockets[0]?.readyState).toBe(3));
    conn.drain();
    release();
    const started = Date.now();
    expect(await conn.done).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });
});

describe("start: the program's end stops host services", () => {
  beforeEach(scopeDaemonExits);
  const HOST_KEY = "ext.agents";
  // a real host process: it listens on its socket until it is stopped
  const HOST_MAIN = `require("node:net").createServer(() => {}).listen(process.env.${DEVICE_SERVICE_SOCKET_ENV});
process.on("SIGTERM", () => process.exit(0));
`;
  const hostEnsure = () => ({
    op: "service.ensure",
    rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
    host: true,
    placement: { placementId: "p", generation: 1 },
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
    const s = staged({ cred });
    // the owner allowed host services and these files on the machine
    const consent = new ConsentStore(state);
    consent.set("hostServices", true);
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
    // The exit notification can precede launch record cleanup. Reconnect follows both.
    await k.waitFor("second hello", () => k.of("hello", 1)[0]);
    await hostStopped(s, pid);
    expect(errs.join("\n")).toContain(PROVIDER_OFF_MESSAGE.en);
    expect(readFileSync(join(state, "commands.log"), "utf8")).toContain(
      JSON.stringify(PROVIDER_OFF_MESSAGE.en),
    );
    // not a terminal end: it reconnects; while the provider stays off the kernel closes the
    // hello with 4004 again, and status says why
    k.sockets[1]?.close(DEVICE_CLOSE_PROVIDER_OFF, "provider off");
    await k.waitFor("third hello", () => k.of("hello", 2)[0]);
    expect(states).toContainEqual({ connection: "offline", reason: PROVIDER_OFF_MESSAGE.en });
    // the provider is on again: the kernel's owed stop of the already-stopped service answers ok
    k.ready(2);
    const stop = {
      service: HOST_KEY,
      placementId: "p",
      machineId: "01234567-89ab-4abc-8123-456789abcdef",
    };
    k.send(2, {
      type: "req",
      id: "owed-stop",
      deadlineMs: 5000,
      body: { op: "service.stopHost", ...stop },
    });
    expect(await k.answer("owed-stop")).toMatchObject({ ok: true, result: stop });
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

it("bounds retained private origins and requires matching reboot evidence and final confirmation", async () => {
  const boot = randomUUID(),
    prior = randomUUID();
  const ids: string[] = [];
  for (let i = 0; i < 18; i++) {
    const cred = credential({ credential: `old${i}` });
    writeCredential(state, cred);
    const id = randomUUID();
    ids.push(id);
    new DebtKeys(state, cred, () => prior).open(prior)?.ready(id);
  }
  const cred = credential({ credential: "fresh" });
  writeCredential(state, cred);
  const keys = new DebtKeys(state, cred, () => boot);
  const first = keys.open(boot);
  const second = keys.open(boot);
  const third = keys.open(boot);
  const machineId = first?.program.debtOrigins?.[0];
  if (!first || !machineId) throw Error("Missing original");
  expect(first.program.debtOrigins).toHaveLength(8);
  expect(
    new Set([
      ...(first.program.debtOrigins ?? []),
      ...(second?.program.debtOrigins ?? []),
      ...(third?.program.debtOrigins ?? []),
    ]),
  ).toEqual(new Set(ids.slice(-8)));
  const dir = join(state, readdirSync(state).find((n) => n.startsWith("debt-")) ?? "");
  const files = readdirSync(dir).filter((n) => n.endsWith(".json"));
  expect(files).toHaveLength(9);
  for (const name of files) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
  const frame = {
    type: "debt.settle" as const,
    machineId,
    newMachineId: randomUUID(),
    attempt: randomUUID(),
    bootId: prior,
    currentBootId: boot,
    work: [],
  };
  const verifyWork = vi.fn(async () => []);
  expect(
    await first.settle({ ...frame, attempt: randomUUID(), bootId: randomUUID() }, verifyWork),
  ).toMatchObject({ ok: false });
  expect(await first.settle(frame, verifyWork)).toMatchObject({
    ok: true,
    mode: "reboot",
    work: [],
    proof: expect.stringMatching(/^[a-f0-9]{128}$/),
  });
  expect(verifyWork).not.toHaveBeenCalled();
  first.complete({ ...frame, newMachineId: randomUUID() });
  expect(readdirSync(dir).filter((n) => n.endsWith(".json"))).toHaveLength(9);
  const other = { ...cred, orgId: "different" };
  writeCredential(state, other);
  expect(new DebtKeys(state, other, () => boot).open(boot)?.program.debtOrigins).toBeUndefined();
  expect(await first.settle({ ...frame, attempt: randomUUID() }, verifyWork)).toMatchObject({
    ok: false,
  });
  writeCredential(state, cred);
  const old = readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .find((n) => JSON.parse(readFileSync(join(dir, n), "utf8")).machineId === machineId);
  if (!old) throw Error("Missing original key");
  rmSync(join(dir, old));
  expect(await first.settle({ ...frame, attempt: randomUUID() }, verifyWork)).toMatchObject({
    ok: false,
  });
});

it("binds a canonical hello to prior uppercase records without counting casing as a reboot", async () => {
  const boot = "ABCDEF01-0000-4000-8000-ABCDEF012345";
  const machineId = randomUUID();
  const prior = credential();
  writeCredential(state, prior);
  new DebtKeys(state, prior, () => boot).open(boot)?.ready(machineId);
  const cred = { ...prior, credential: "second" };
  writeCredential(state, cred);
  const keys = new DebtKeys(state, cred, () => boot);
  const conn = keys.open(boot);
  if (!conn) throw Error("Missing connection");
  const work = [{ tag: commandTag("owed") }];
  const frame = {
    type: "debt.settle" as const,
    attempt: randomUUID(),
    machineId,
    newMachineId: randomUUID(),
    bootId: boot,
    currentBootId: boot.toLowerCase(),
    work,
  };
  const verifyWork = vi.fn(async () => work);
  expect(await conn.settle({ ...frame, currentBootId: randomUUID() }, verifyWork)).toMatchObject({
    ok: false,
  });
  expect(verifyWork).not.toHaveBeenCalled();
  expect(await conn.settle(frame, verifyWork)).toMatchObject({
    ok: true,
    mode: "exact",
    bootId: frame.currentBootId,
    work,
  });
  expect(verifyWork).toHaveBeenCalledOnce();
});

it("fits exact exits to the frame and refuses changed credentials during verification", async () => {
  const boot = randomUUID(),
    machineId = randomUUID(),
    newMachineId = randomUUID();
  const prior = credential();
  writeCredential(state, prior);
  new DebtKeys(state, prior, () => boot).open(boot)?.ready(machineId);
  const cred = { ...prior, credential: "second", maxFrameBytes: 1024 };
  writeCredential(state, cred);
  const conn = new DebtKeys(state, cred, () => boot).open(boot);
  if (!conn) throw Error("Missing connection");
  const work = Array.from({ length: 16 }, (_, i) => ({ tag: commandTag(`cap-${i}`) }));
  const frame = {
    type: "debt.settle" as const,
    attempt: randomUUID(),
    machineId,
    newMachineId,
    bootId: boot,
    currentBootId: boot,
    work,
  };
  const receipt = await conn.settle(frame, async () => work);
  if (!receipt.ok) throw Error("No receipt");
  expect(Buffer.byteLength(JSON.stringify(receipt))).toBeLessThanOrEqual(1024);
  expect(receipt.work.length).toBeLessThan(work.length);
  expect(receipt.work).toEqual(work.slice(0, receipt.work.length));
  expect(
    await conn.settle({ ...frame, attempt: randomUUID() }, async () => {
      writeCredential(state, { ...cred, credential: "different" });
      return work;
    }),
  ).toMatchObject({ ok: false });
});

it("replays only a committed completion for the same original attempt and replacement key before ready", async () => {
  const prior = randomUUID(),
    boot = randomUUID(),
    machineId = randomUUID(),
    newMachineId = randomUUID();
  const old = credential();
  writeCredential(state, old);
  new DebtKeys(state, old, () => prior).open(prior)?.ready(machineId);
  const cred = { ...old, credential: "replacement" };
  writeCredential(state, cred);
  const session = () => new DebtKeys(state, cred, () => boot).open(boot);
  const challenge = {
    type: "debt.settle" as const,
    machineId,
    newMachineId,
    attempt: randomUUID(),
    work: [],
    bootId: prior,
    currentBootId: boot,
  };
  expect(await session()?.settle(challenge, async () => [])).toMatchObject({
    ok: true,
    mode: "reboot",
  });
  const replay = { machineId, newMachineId, attempt: challenge.attempt };
  session()?.complete({ ...replay, attempt: randomUUID() });
  session()?.complete({ ...replay, newMachineId: randomUUID() });
  const foreign = { ...cred, credential: "foreign" };
  writeCredential(state, foreign);
  new DebtKeys(state, foreign, () => boot).open(boot)?.complete(replay);
  for (let i = 0; i < 10; i++) {
    const interim = { ...cred, credential: randomUUID() };
    writeCredential(state, interim);
    new DebtKeys(state, interim, () => boot).open(boot)?.ready(randomUUID());
  }
  writeCredential(state, cred);
  expect(session()?.program.debtOrigins).toContain(machineId);
  session()?.complete(replay);
  expect(session()?.program.debtOrigins).not.toContain(machineId);
});

function currentKeyFile() {
  const dir = join(state, readdirSync(state).find((n) => n.startsWith("debt-")) ?? "");
  return join(dir, readdirSync(dir).find((n) => n.endsWith(".json")) ?? "");
}

it.each(["corrupt", "permissions", "missing"])(
  "keeps authenticated admission without settlement when the current key fails (%s)",
  async (failure) => {
    const boot = randomUUID(),
      machineId = randomUUID();
    const cred = credential();
    writeCredential(state, cred);
    const warn = vi.fn();
    const first = new DebtKeys(state, cred, () => boot, warn).open(boot);
    if (!first) throw Error("Missing first hello");
    const file = currentKeyFile();
    first.ready(machineId);
    if (failure === "corrupt") writeFileSync(file, "invalid sensitive content");
    else if (failure === "missing") rmSync(file);
    else chmodSync(file, 0o644);
    const keys = new DebtKeys(state, cred, () => boot, warn);
    const connection = keys.open(boot);
    if (!connection) throw Error("Missing degraded session");
    expect(connection.program).toEqual({});
    connection.ready(machineId);
    expect(keys.machineId()).toBe(machineId);
    expect(keys.open(boot)?.program).toEqual({});
    expect(warn.mock.calls).toEqual([
      ["Device continuity key unavailable. Automatic settlement is disabled."],
    ]);
    if (failure === "missing") expect(statSync(file, { throwIfNoEntry: false })).toBeUndefined();
    writeCredential(state, { ...cred, credential: "changed" });
    expect(() => connection.ready(machineId)).toThrow(/Enrollment changed/);
  },
);

it("keeps the authenticated machine when persisting ready fails", () => {
  const boot = randomUUID(),
    machineId = randomUUID(),
    cred = credential();
  writeCredential(state, cred);
  const warn = vi.fn();
  const keys = new DebtKeys(state, cred, () => boot, warn);
  const session = keys.open(boot);
  if (!session) throw Error("Missing session");
  const file = currentKeyFile();
  mkdirSync(`${file}.${process.pid}.tmp`);
  session.ready(machineId);
  expect(keys.machineId()).toBe(machineId);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(keys.open(boot)?.program).toEqual({});
});
