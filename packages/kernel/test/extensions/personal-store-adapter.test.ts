import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { ExtensionHost, storageCandidates } from "../../src/extensions/host.js";
import { PersonalStoreSlots } from "../../src/extensions/isolated/backends/personal-store.js";
import { personalStorageTreeDigest } from "../../src/extensions/isolated/personal-store/identity.js";
import { IsolatedRpcPeer, readRpcCredential } from "../../src/extensions/isolated/rpc.js";
import { ExtensionSandboxUnconfirmedCleanupError } from "../../src/extensions/isolated/sandbox.js";
import { personalStorageStatus } from "../../src/extensions/isolated/status.js";
import { StorageReadiness } from "../../src/extensions/isolated/storage-readiness.js";
import { ExtensionPermissions } from "../../src/extensions/permissions.service.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";

const files = new Map([["index.js", "1".repeat(64)]]);
const treeDigest = personalStorageTreeDigest(files);
const identity = {
  treeDigest,
  npm: "@capybara-hq/plugin-object-store-s3",
  version: "1.0.0",
  integrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
  sha256: "a".repeat(64),
  entry: "./index.js",
};
const session = randomUUID();
const start = () => ({
  sandboxId: randomUUID(),
  session,
  package: { root: "/unused", files },
  laneClass: "control" as const,
  priority: "demand" as const,
});
const context = { mode: "registration" as const, orgId: undefined };
let root: string;
let slots: PersonalStoreSlots;
let controller: AbortController;
const boot = "a".repeat(32);
let connection = 0;
const generation = "f".repeat(64);
const backend = () => slots.bind(identity, async () => generation);
const open = () =>
  new PersonalStoreSlots(root, process.getuid?.() ?? -1, "trial", "api", session, {
    signal: controller.signal,
    assertFresh: () => controller.signal.throwIfAborted(),
  });
beforeEach(async () => {
  root = await mkdtemp("/tmp/ps3-");
  for (const s of ["control", "standard"]) await mkdir(join(root, s), { mode: 0o700 });
  controller = new AbortController();
  slots = open();
});
afterEach(async () => {
  controller.abort();
  await slots.endSession().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

async function dial(slot = "control", allowHalfOpen = false): Promise<Socket> {
  const end = performance.now() + 2000;
  while (performance.now() < end) {
    const s = createConnection({ path: join(root, slot, "role"), allowHalfOpen });
    s.on("error", () => {});
    try {
      await once(s, "connect");
      return s;
    } catch {
      s.destroy();
      await setImmediate();
    }
  }
  throw new Error("listener missing");
}
function hello(receipt = "-", id = boot, slot = "control") {
  return `${[
    "PS1",
    "HELLO",
    "trial",
    "api",
    slot,
    treeDigest,
    id,
    (++connection).toString(16).padStart(32, "0"),
    receipt,
  ].join(" ")}\n`;
}
async function answerPing(
  receipt: string,
  reply?: (s: Socket, pong: string) => void,
  line = hello(receipt),
) {
  const s = await dial("control", true);
  let ping = "";
  s.on("data", (chunk: Buffer) => {
    ping += chunk.toString();
  });
  const ended = once(s, "end");
  s.write(line);
  await ended;
  const fields = ping.trim().split(" ");
  expect(fields.slice(0, 4)).toEqual(["PS1", "PING", boot, line.split(" ")[7]]);
  expect(fields[4]).toMatch(/^[a-f0-9]{32}$/);
  expect(ping).toBe(`${fields.slice(0, 5).join(" ")}\n`);
  const pong = ping.replace(" PING ", " PONG ");
  if (reply) reply(s, pong);
  else s.end(pong);
  return pong;
}
async function admit(slot = "control", receipt = "-") {
  const s = await dial(slot);
  const line = hello(receipt, boot, slot);
  s.write(line);
  const [bytes] = await once(s, "data");
  s.pause();
  const start = bytes.toString();
  expect(start.split(" ").slice(0, 4)).toEqual(["PS1", "START", ...line.split(" ").slice(6, 8)]);
  expect(start.endsWith(`${generation}\n`)).toBe(true);
  s.write(start.replace(" START ", " STARTED "));
  const key = await readRpcCredential(s, AbortSignal.timeout(1000));
  s.write(key);
  return { s, debt: start.trim().split(" ").slice(4).join(" ") };
}
it("charges until exact retirement on a fresh connection and holds exclusive ownership", async () => {
  const b = backend();
  const input = start();
  const launched = b.start(input, context);
  const { s, debt } = await admit();
  expect(debt.split(" ")[2]).toBe(input.sandboxId);
  const lane = await launched;
  expect(() => open()).toThrow();
  await expect(b.start(start(), context)).rejects.toThrow();
  s.destroy();
  await lane.exited;
  const closing = lane.close();
  const wrong = await dial();
  wrong.end(hello(debt, "b".repeat(32)));
  await expect(closing).rejects.toThrow();
  expect(b.capacity()?.admits("control")).toBe(false);
  await slots.checkControl();
  expect(slots.confirmed()).toBe(false);
  expect(b.capacity()?.admits("control")).toBe(false);
  const retry = lane.close();
  (await dial()).end(hello(debt));
  await retry;
  expect(b.capacity()?.admits("control")).toBe(true);
  await slots.endSession();
  slots = open();
  const again = backend().start(start(), context);
  const next = await admit("control", debt);
  const close = (await again).close();
  (await dial()).end(hello(next.debt));
  await close;
});
it.each(["wrong-tree", "wrong-role", "trailing", "non-ascii", "oversize"])(
  "rejects %s without issuing START",
  async (bad) => {
    const pending = backend().start(start(), context);
    const s = await dial();
    const h = hello();
    s.write(
      bad === "wrong-tree"
        ? h.replace(treeDigest, "0".repeat(64))
        : bad === "wrong-role"
          ? h.replace("api", "gateway")
          : bad === "oversize"
            ? "x".repeat(16385)
            : bad === "non-ascii"
              ? h.replace("PS1", "ÐS1")
              : `${h}x`,
    );
    await expect(pending).rejects.toThrow();
    s.destroy();
  },
);
it("keeps uncertain START charged and cancels a live deployment lane on profile loss", async () => {
  const b = backend();
  const pending = b.start(start(), context);
  const s = await dial();
  s.write(hello());
  await once(s, "data");
  s.end("PS1 STARTED wrong\n");
  await expect(pending).rejects.toBeInstanceOf(ExtensionSandboxUnconfirmedCleanupError);
  expect(b.capacity()?.admits("control")).toBe(false);
  const live = b.start(
    { ...start(), laneClass: "standard" },
    { mode: "deployment", orgId: undefined },
  );
  await admit("standard");
  const lane = await live;
  controller.abort();
  await lane.exited;
  expect(lane.input.destroyed).toBe(true);
});
it("refuses arbitrary package, class, credentials, attachment and org before listening", async () => {
  const b = backend();
  for (const extra of [
    { laneClass: "stream" as const },
    { postgres: { port: 1, accept: vi.fn() } },
    { package: { root: "/", files: new Map() } },
    { credential: "secret" },
    { session: randomUUID() },
  ]) {
    await expect(b.start({ ...start(), ...extra }, context)).rejects.toThrow();
  }
  await expect(b.start(start(), { ...context, orgId: "org" })).rejects.toThrow();
  await expect(b.start(start(), { ...context, mode: "deployment" })).rejects.toThrow();
});
it("refuses unsafe private directories and never replaces a socket path", async () => {
  await slots.endSession();
  await chmod(join(root, "standard"), 0o755);
  expect(() => open()).toThrow();
  await chmod(join(root, "standard"), 0o700);
  await symlink("/tmp", join(root, "control", "role"));
  expect(() => open()).toThrow();
});

it("keeps the required release first even when an older extra store is enabled", () => {
  const extra = { name: "extra", section: { manifest: { provides: ["object-store@1"] } } };
  const required = { ...extra, name: "object-store-s3", required: true, personalStorage: identity };
  expect(storageCandidates([extra, required] as never)).toEqual([required]);
});
it("clears verified status on readiness loss, changed pin or missing proof", () => {
  let ready = true;
  const active = {
    personalStorage: identity,
    isolated: true,
    version: "1.0.0",
    sha256: identity.sha256,
    storageReady: () => ready,
  };
  expect(personalStorageStatus(active, identity).state).toBe("verified");
  ready = false;
  expect(personalStorageStatus(active, identity).state).toBe("unavailable");
  ready = true;
  expect(personalStorageStatus(active, { ...identity, sha256: "c".repeat(64) }).state).toBe(
    "unavailable",
  );
  expect(personalStorageStatus(undefined).state).toBe("unavailable");
});
it("fences convergence and recovery before using stale placement", async () => {
  const host = Object.create(ExtensionHost.prototype);
  const desired = vi.fn(async () => []);
  Object.assign(host, {
    config: { get: () => ({ extensionHost: { personalStorage: true } }) },
    profile: {
      assertFresh() {
        throw new Error("expired");
      },
    },
    serial: (fn: () => unknown) => fn(),
    installLoader: { desired },
    storageGates: new WeakMap(),
  });
  await expect(host.converge()).rejects.toThrow("expired");
  await expect(host.prepareStorage({})).rejects.toThrow("expired");
  expect(desired).not.toHaveBeenCalled();
});

it("accepts no replayed HELLO, even after an abandoned grant read", async () => {
  const abort = new AbortController();
  const line = hello();
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const reading = slots
    .bind(identity, () => {
      enter();
      return new Promise<string>(() => {});
    })
    .start({ ...start(), signal: abort.signal }, context);
  const s = await dial();
  s.write(line);
  const disconnected = once(s, "close");
  await entered;
  abort.abort();
  await expect(reading).rejects.toThrow();
  await disconnected;
  expect(s.bytesRead).toBe(0);
  const authorize = vi.fn(async () => generation);
  const repeated = slots.bind(identity, authorize).start(start(), context);
  const again = await dial();
  again.end(line);
  await expect(repeated).rejects.toThrow();
  expect(authorize).not.toHaveBeenCalled();
  expect(backend().capacity()?.admits("control")).toBe(true);
  const pending = backend().start(start(), context);
  const peer = await dial();
  peer.write(hello());
  const [bytes] = await once(peer, "data");
  const challenge = bytes.toString().split(" ");
  const debt = challenge.slice(4).join(" ").trim();
  const connection = challenge[3];
  peer.end("bad\n");
  const err = await pending.catch((e) => e);
  expect(err).toBeInstanceOf(ExtensionSandboxUnconfirmedCleanupError);
  const retry = err.retryRemove();
  const replay = hello(debt).split(" ");
  replay[7] = connection;
  (await dial()).end(replay.join(" "));
  await expect(retry).rejects.toThrow();
  expect(slots.confirmed()).toBe(false);
  const stale = err.retryRemove();
  (await dial()).end(hello(debt.replace(generation, "e".repeat(64))));
  await expect(stale).rejects.toThrow();
  const exact = err.retryRemove();
  (await dial()).end(hello(debt));
  await exact;
  expect(slots.confirmed()).toBe(false);
});

it("refuses a bad credential echo and reconciles the charged START", async () => {
  const pending = backend().start(start(), context);
  const s = await dial();
  s.write(hello());
  const [bytes] = await once(s, "data");
  s.pause();
  const startLine = bytes.toString();
  s.write(startLine.replace(" START ", " STARTED "));
  const credential = await readRpcCredential(s, AbortSignal.timeout(1000));
  credential[0] = (credential[0] ?? 0) ^ 1;
  s.write(credential);
  const error = await pending.catch((e) => e);
  expect(error).toBeInstanceOf(ExtensionSandboxUnconfirmedCleanupError);
  const closing = error.retryRemove();
  (await dial()).end(hello(startLine.trim().split(" ").slice(4).join(" ")));
  await closing;
  expect(slots.confirmed()).toBe(false);
});

it("cancels a waiting listener without accepting a later connection", async () => {
  const abort = new AbortController();
  const pending = backend().start({ ...start(), signal: abort.signal }, context);
  abort.abort();
  await expect(pending).rejects.toThrow();
  expect(backend().capacity()?.admits("control")).toBe(true);
});

it("reports local evidence only and clears it when a grant or instance changes during confirmation", async () => {
  const service = Object.create(ExtensionPermissions.prototype);
  let active: unknown;
  const instance = {
    personalStorage: identity,
    personalStorageGeneration: 7,
    isolated: true,
    version: identity.version,
    sha256: identity.sha256,
    storageReady: () => true,
    confirmPersonalStorage: vi.fn(async () => true),
  };
  Object.assign(service, {
    registry: { current: () => active },
    config: { get: () => ({ extensionHost: { personalStorage: true } }) },
    isolation: {
      replicas: async () => ({
        state: "not_configured",
        replicas: [{ state: "available" }],
        paused: [],
      }),
    },
  });
  const status = () => service.isolationStatus();
  expect((await status()).personalStorage.state).toBe("unavailable");
  active = instance;
  expect(await status()).toEqual({
    state: "not_configured",
    personalStorage: { state: "verified", plugin: "object-store-s3", version: identity.version },
  });
  instance.confirmPersonalStorage.mockResolvedValueOnce(false);
  expect((await status()).personalStorage.state).toBe("unavailable");
  instance.confirmPersonalStorage.mockImplementationOnce(async () => {
    active = undefined;
    return true;
  });
  expect((await status()).personalStorage.state).toBe("unavailable");
});

it("exchanges real RPC frames on the authenticated transport and closes both ends", async () => {
  const input = start();
  const opened = backend().start(input, context);
  const { s, debt } = await admit();
  const child = new IsolatedRpcPeer(s, s, {
    handle: async (method, payload) => ({ method, payload }),
  });
  s.resume();
  const sandbox = await opened;
  const parent = new IsolatedRpcPeer(sandbox.output, sandbox.input, { handle: async () => null });
  try {
    const payload = { nonce: input.sandboxId };
    await expect(parent.call("initialize", payload, { timeoutMs: 1000 })).resolves.toEqual({
      method: "initialize",
      payload,
    });
  } finally {
    parent.close();
    child.close();
    const closing = sandbox.close();
    (await dial()).end(hello(debt));
    await closing;
    await sandbox.exited;
  }
});

it("requires the same live grant after authentication before exposure to RPC", async () => {
  const authorize = vi.fn().mockResolvedValueOnce(generation).mockResolvedValue("e".repeat(64));
  const opened = slots.bind(identity, authorize).start(start(), context);
  const { debt } = await admit();
  const refused = await opened.catch((err) => err);
  expect(refused).toBeInstanceOf(ExtensionSandboxUnconfirmedCleanupError);
  const closing = refused.retryRemove();
  (await dial()).end(hello(debt));
  await closing;
});

const name = "object-store-s3";
function storageHost(failProbe = false, wrongReceipt = false, legacy = false) {
  const host = Object.create(ExtensionHost.prototype);
  const registry = new ExtensionRegistry();
  const events: string[] = [];
  const manifest = {
    name,
    provides: ["object-store@1"],
    config: { deployment: z.object({ bucket: z.string() }) },
  };
  const spec = {
    manifest,
    isolated: { personalStorage: identity },
    source: "install",
    sha256: identity.sha256,
    config: { bucket: "old" },
  };
  const desired = [
    {
      ...spec,
      name,
      required: true,
      personalStorage: identity,
      migratedSha: null,
      blobStore: "pg",
      section: { manifest: { name, provides: manifest.provides, config: { deployment: [] } } },
    },
  ];
  let receipt = "-";
  let control = "-";
  let count = 0;
  const setup = async (next: typeof spec) => {
    const id = ++count;
    events.push(`register${id}`);
    const b = backend();
    const registering = b.start(start(), context);
    control = (await admit("control", control)).debt;
    const registered = (await registering).close();
    (await dial()).end(hello(control));
    await registered;
    let close: (() => Promise<void>) | undefined;
    const gate = new StorageReadiness(controller.signal);
    gate.bind(
      async () => {
        events.push(`probe${id}`);
        if (failProbe) throw new Error("backend unreachable");
      },
      () => next.config,
    );
    const inst = {
      ...next,
      name,
      personalStorage: identity,
      confirmedForCutover: () => true,
      routes: [],
      beginIsolatedDrain: () => {},
      inflight: { drain: async () => {}, abort: () => {} },
      dispose: async () => {
        await close?.();
      },
    };
    host.storageGates.set(inst, gate);
    host.isolatedWarmChecks.set(
      inst,
      async (_: unknown, check?: { preparing: boolean }) =>
        Object.is(registry.current(name), inst) || !!check?.preparing,
    );
    host.isolatedLanes.set(inst, {
      activate: () => {},
      warmStatus: () => Number(!!close),
      warmTargets: () => [],
      beginDrain: async () => {
        expect(() => host.assertStorageReady()).toThrow();
        events.push(`drain${id}`);
      },
      prewarm: async () => {
        if (close) return true;
        if (!b.capacity()?.admits("standard")) return false;
        const launch = b.start(
          { ...start(), laneClass: "standard" },
          { mode: "deployment", orgId: undefined },
        );
        receipt = (await admit("standard", receipt)).debt;
        const lane = await launch;
        close = async () => {
          const retired = lane.close();
          (await dial("standard")).end(hello(wrongReceipt ? "-" : receipt, boot, "standard"));
          await retired;
          events.push(`retire${id}`);
        };
        return true;
      },
    });
    return inst;
  };
  Object.assign(host, {
    registry,
    setup,
    options: {},
    profile: { signal: controller.signal, assertFresh: () => controller.signal.throwIfAborted() },
    createPersonalSlots: () => slots,
    config: {
      get: () => ({
        roles: ["api"],
        deployment: { id: "trial" },
        extensionHost: { personalStorage: true },
        packages: {},
        extensionPermissions: {},
        extensionConfig: {},
      }),
    },
    sources: new Map(),
    declaredIsolation: new Map(),
    specs: new Map(),
    storageGates: new WeakMap(),
    isolatedLanes: new WeakMap(),
    isolatedWarmChecks: new WeakMap(),
    isolatedAuthority: new WeakMap(),
    withdrawnCutovers: new Map(),
    unloadedForDependency: new Set(),
    silentToolWarnings: new Set(),
    drainingInstances: new Set(),
    drainingRoutes: new Set(),
    grantEpoch: { start: () => {}, fresh: () => 1, ensureFresh: async () => {} },
    abort: controller,
    stopStorageProbes: controller,
    status: {},
    log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
    claimNames: vi.fn(),
    noteDisplayNames: vi.fn(),
    noteDeclared: vi.fn(),
    declaredAdmission: async () => new Map(),
    refreshPolicyExpectations: vi.fn(),
    reloadSetupTimeoutMs: () => 3000,
    disposeTimeoutMs: () => 1000,
    drainMs: () => 1000,
    serial: (fn: () => unknown) => fn(),
    cancelWarmCutover: vi.fn(),
    assertCurrentInstall: vi.fn(),
    cascade: vi.fn(),
    writeStatus: vi.fn(),
    checkConfigUi: vi.fn(),
    reportSecrets: vi.fn(),
    rawConfigOf: async () => ({ bucket: "new" }),
    applyInstalls: async () => {
      const inst = await host.setupReplacement(spec);
      const preparing = host.prepareStorage(inst);
      if (!slots.confirmed()) {
        if (legacy) (await dial()).end(hello(control));
        else await answerPing(control);
      }
      await preparing;
      host.specs.set(name, spec);
      host.switchGeneration(inst);
      return new Map();
    },
  });
  return {
    host,
    events,
    control: () => control,
    load: async () => {
      await host.load({ installs: { desired: async () => desired } });
      host.workersOpen = true;
    },
  };
}
it("requires an actual first probe even with an empty object library", async () => {
  const { load, events, host } = storageHost(true);
  await expect(load()).rejects.toThrow(/backend/);
  expect(events).toEqual(["register1", "probe1", "retire1"]);
  expect(() => host.assertStorageReady()).toThrow();
});
it.each(["reload", "applyDeploymentConfig"])(
  "retires before single-slot %s and reprobes",
  async (method) => {
    const { load, host, events } = storageHost();
    await load();
    host.assertStorageReady();
    await host[method](name);
    expect(events).toEqual(["register1", "probe1", "drain1", "retire1", "register2", "probe2"]);
    host.assertStorageReady();
  },
);
it("leaves the role unavailable on unconfirmed retirement", async () => {
  const { load, host, events } = storageHost(false, true);
  await load();
  await expect(host.reload(name)).rejects.toThrow();
  expect(events).toEqual(["register1", "probe1", "drain1"]);
  expect(() => host.assertStorageReady()).toThrow();
});
it("expires idle control evidence and requires a new probe after same-boot recovery", async () => {
  expect(slots.confirmed()).toBe(false);
  const { load, host, control } = storageHost();
  await load();
  host.assertStorageReady();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000);
  try {
    expect(() => host.assertStorageReady()).toThrow();
  } finally {
    clock.mockRestore();
  }
  for (const id of ["b".repeat(32), boot]) {
    const checking = slots.checkControl();
    if (id === boot) await answerPing(control());
    else (await dial()).end(hello(control(), id));
    await checking;
    expect(slots.confirmed()).toBe(id === boot);
    expect(() => host.assertStorageReady()).toThrow();
  }
  await host.prepareStorage(host.registry.current(name), true);
  host.assertStorageReady();
  const checking = slots.checkControl();
  (await dial()).destroy();
  await checking;
  expect(() => host.assertStorageReady()).toThrow();
});

it("checks idle control automatically, yields to setup and stops on lease loss", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const { load, host, control } = storageHost();
    await load();
    const tick = vi.spyOn(slots, "checkControl");
    vi.advanceTimersByTime(3000);
    const idle = await dial();
    const pending = backend().start(start(), { ...context, mode: "setupCheck" });
    const next = await admit("control", control());
    idle.destroy();
    const close = (await pending).close();
    (await dial()).end(hello(next.debt));
    await close;
    host.assertStorageReady();
    vi.advanceTimersByTime(3000);
    (await dial()).end(hello(next.debt, "c".repeat(32)));
    await tick.mock.results.at(-1)?.value;
    expect(() => host.assertStorageReady()).toThrow();
    controller.abort();
    vi.advanceTimersByTime(6000);
    expect(tick).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("never publishes storage on HELLO alone from a legacy slot", async () => {
  const { load, events, host } = storageHost(false, false, true);
  await expect(load()).rejects.toThrow();
  expect(events).toEqual(["register1"]);
  expect(() => host.assertStorageReady()).toThrow();
});
it("bounds idle history, rejects old responses across rotation and preserves admission receipts", async () => {
  const { load, control } = storageHost();
  await load();
  const state = (
    slots as unknown as {
      slots: { control: { observations: Set<unknown>; connections: Set<string> } };
    }
  ).slots.control;
  const charged = state.connections.size;
  const seen = new Set();
  let old = "";
  const original = hello(control());
  for (let i = 0; i < 70; i++) {
    const check = Promise.all([slots.checkControl(), slots.checkControl()]);
    const pong = await answerPing(control(), undefined, i ? hello(control()) : original);
    old ||= pong;
    expect(seen.has(pong.split(" ")[4])).toBe(false);
    seen.add(pong.split(" ")[4]);
    await check;
    expect(slots.confirmed()).toBe(true);
    expect(state.observations.size).toBeLessThanOrEqual(64);
    expect(state.connections.size).toBe(charged);
  }
  const duplicate = hello(control());
  const accepted = slots.checkControl();
  await answerPing(control(), undefined, duplicate);
  await accepted;
  const repeated = slots.checkControl();
  (await dial()).end(duplicate);
  await repeated;
  expect(slots.confirmed()).toBe(false);
  const replay = slots.checkControl();
  await answerPing(control(), (s) => s.end(old), original);
  await replay;
  expect(slots.confirmed()).toBe(false);
  const recover = slots.checkControl();
  await answerPing(control());
  await recover;
  expect(slots.confirmed()).toBe(true);
});
it.each(["wrong", "trailing", "split", "timeout", "closed"])(
  "rejects %s PONG and recovers on fresh proof",
  async (fault) => {
    const { load, control, host } = storageHost();
    await load();
    const checking = slots.checkControl();
    let peer: Socket | undefined;
    await answerPing(control(), (s, pong) => {
      peer = s;
      if (fault === "timeout") return;
      if (fault === "closed") return s.end();
      if (fault === "wrong") return s.end(pong.replace(boot, "d".repeat(32)));
      if (fault === "split") {
        s.write(pong);
        void setImmediate().then(() => s.end("x"));
        return;
      }
      s.end(`${pong}x`);
    });
    await checking;
    peer?.destroy();
    expect(slots.confirmed()).toBe(false);
    const recovered = slots.checkControl();
    await answerPing(control());
    await recovered;
    expect(slots.confirmed()).toBe(true);
    expect(() => host.assertStorageReady()).toThrow();
  },
);
