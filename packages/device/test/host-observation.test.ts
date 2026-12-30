import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICE_SERVICE_PLACEMENT_ENV } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { HostContainment } from "../src/services/host-containment.js";
import { hostServiceLauncher } from "../src/services/host-launcher.js";
import type { ServiceLaunch } from "../src/services/supervisor.js";

const name = "local-agents.agents";
const placement = randomUUID();
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const entry = `
const fs = require("node:fs");
fs.writeFileSync("entered", "");
const descriptor = Object.getOwnPropertyDescriptor(globalThis, Symbol.for("capybara.localObservationV1"));
const read = Object.getOwnPropertyDescriptor(globalThis, Symbol.for("capybara.localSessionReadV1"));
if (read) {
  const reg = JSON.parse(fs.readFileSync("run/local-agents.agents.json"));
  if (reg.pid !== process.pid || reg.observation !== "pending") throw Error("Missing registration");
  console.log("read", read.value, read.enumerable, read.writable, read.configurable);
  if (process.send) console.log("unexpected IPC");
  if (process.argv[2] !== "legacy") {
    const peer = new (require("node:net").Socket)({ fd:read.value, readable:true, writable:true });
    peer.on("error", () => peer.destroy());
    peer.on("data", data => peer.write("read:" + data));
    peer.once("close", () => console.log("read closed"));
  }
}
if (descriptor) {
  const reg = JSON.parse(fs.readFileSync("run/local-agents.agents.json"));
  if (reg.pid !== process.pid || reg.observation !== "pending") throw Error("Missing registration");
  console.log("fd", descriptor.value, descriptor.enumerable);
  if (process.send) console.log("unexpected IPC");
  const { execFileSync } = require("node:child_process");
  const child = execFileSync(process.execPath, ["-e", \`
    if (globalThis[Symbol.for("capybara.localObservationV1")] !== undefined) process.exit(2);
    try {
      if (require("node:fs").fstatSync(4).isSocket()) process.exit(3);
    } catch (error) {
      if (error.code !== "EBADF") throw error;
    }
    process.stdout.write("private");
  \`]);
  console.log(child.toString());
  if (process.argv[2] !== "legacy") {
    const peer = new (require("node:net").Socket)({ fd:descriptor.value, readable:true, writable:true });
    peer.on("error", () => peer.destroy());
    peer.on("data", data => peer.write(data));
    peer.once("close", () => console.log("disconnected"));
  }
}
console.log("ready");
setInterval(() => {}, 1000);
`;

async function fixture(overrides: Partial<ServiceLaunch> = {}, legacy = false) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "cap-observe-")));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "main.cjs");
  await writeFile(script, entry);
  const recordDir = join(dir, "run");
  let child: ChildProcess | undefined;
  const launcher = hostServiceLauncher({
    recordDir,
    containment: new HostContainment("darwin"),
    loginEnv: async () => ({
      NODE_OPTIONS: "--require=missing-preload",
      ...(legacy && { NODE_CHANNEL_FD: overrides.localReadPlacementId ? "5" : "4" }),
      [DEVICE_SERVICE_PLACEMENT_ENV]: placement,
      CAPYBARA_LOCAL_OBSERVATION: "4",
    }),
    onSpawn(c) {
      child = c;
    },
  });
  const lifecycle = { begin: vi.fn(), confirmExit: vi.fn() };
  const req: ServiceLaunch = {
    name,
    argv: [process.execPath, script, legacy ? "legacy" : "echo"],
    cwd: dir,
    stateDir: dir,
    readRoots: [],
    writeRoots: [],
    unixSockets: [],
    tmpDir: dir,
    hostLifecycle: lifecycle,
    verifyBeforeSpawn: () => {},
    env: { [DEVICE_SERVICE_PLACEMENT_ENV]: placement },
    ...overrides,
  };
  async function launch(loseLifeline = false) {
    const proc = await launcher.launch(req, new AbortController().signal);
    cleanup.push(async () => {
      if (loseLifeline && child?.signalCode)
        await expect(proc.stop(0)).rejects.toThrow("Host pre-stop observation unavailable");
      else await proc.stop(2000);
    });
    await vi.waitFor(() => expect(proc.output()).toContain("ready"));
    return { proc, child };
  }
  return { dir, recordDir, launch, lifecycle, req };
}

it("reserves the private duplex after registration and keeps the lifeline on close", async () => {
  const f = await fixture({ localObservationPlacementId: placement });
  const { proc, child } = await f.launch();
  const channel = proc.localObservation;
  expect(channel).toBeDefined();
  if (!channel) throw Error("Observation missing");
  expect(proc.output()).toContain("fd 4 false");
  expect(proc.output()).toContain("private");
  const reply = once(channel, "data", { signal: AbortSignal.timeout(2000) });
  channel.write("echo");
  expect((await reply)[0].toString()).toBe("echo");
  channel.destroy(new Error("Observation unavailable"));
  await vi.waitFor(() => expect(proc.output()).toContain("disconnected"));
  expect(child?.stdio[3]?.destroyed).toBe(false);
  expect(f.lifecycle.confirmExit).not.toHaveBeenCalled();
  await proc.stop(2000);
  expect(f.lifecycle.confirmExit).toHaveBeenCalledWith(name, f.lifecycle.begin.mock.calls[0]?.[0]);
});

it("stops a legacy daemon even with a saturated unread observation pipe", async () => {
  const f = await fixture({ localObservationPlacementId: placement }, true);
  const { proc } = await f.launch();
  const channel = proc.localObservation;
  if (!channel) throw Error("Observation missing");
  expect(proc.output()).not.toContain("unexpected IPC");
  expect(channel.write(Buffer.alloc(4 * 1024 * 1024))).toBe(false);
  await proc.stop(2000);
  expect(channel.destroyed).toBe(true);
  expect(f.lifecycle.confirmExit).toHaveBeenCalledOnce();
});

it.each([
  ["no opt-in", {}],
  ["different name", { localObservationPlacementId: placement, name: "another.agents" }],
  ["only login placement", { localObservationPlacementId: placement, env: {} }],
  ["different placement", { localObservationPlacementId: randomUUID() }],
  [
    "malformed placement",
    { localObservationPlacementId: "bad", env: { [DEVICE_SERVICE_PLACEMENT_ENV]: "bad" } },
  ],
] as const)("keeps old stdio with %s", async (_, overrides) => {
  const { proc, child } = await (await fixture(overrides)).launch();
  expect(proc.localObservation).toBeUndefined();
  expect(child?.stdio[4]).toBeUndefined();
  expect(proc.output()).toBe("ready\n");
});

it("keeps the gate closed when authority is withdrawn after registration", async () => {
  const f = await fixture({
    localObservationPlacementId: placement,
    verifyBeforeSpawn() {
      if (existsSync(join(f.recordDir, `${name}.json`))) throw Error("revoked");
    },
  });
  await expect(f.launch()).rejects.toThrow("revoked");
  expect(existsSync(join(f.dir, "entered"))).toBe(false);
  expect(f.lifecycle.confirmExit).toHaveBeenCalledOnce();
});

it.each(["hostLifecycle", "verifyBeforeSpawn"] as const)(
  "does not grant the channel without %s",
  async (key) => {
    const f = await fixture({ localObservationPlacementId: placement });
    delete f.req[key];
    const { proc, child } = await f.launch();
    expect(proc.localObservation).toBeUndefined();
    expect(child?.stdio[4]).toBeUndefined();
    expect(proc.output()).toBe("ready\n");
  },
);

it("still stops the group on lifeline loss and keeps an unverified exit pending", async () => {
  const f = await fixture({ localObservationPlacementId: placement });
  const { proc, child } = await f.launch(true);
  expect(proc.localObservation?.destroyed).toBe(false);
  if (!child?.stdio[3]) throw Error("Missing lifeline");
  child.stdio[3].destroy();
  await expect(proc.exited).rejects.toThrow("Host pre-stop observation unavailable");
  expect(proc.localObservation?.destroyed).toBe(true);
  expect(f.lifecycle.confirmExit).not.toHaveBeenCalled();
  expect(existsSync(join(f.recordDir, `${name}.json`))).toBe(true);
});

it.each([true, false])(
  "keeps the read pipe independent of passive observation (%s)",
  async (observe) => {
    const f = await fixture({
      localReadPlacementId: placement,
      ...(observe && { localObservationPlacementId: placement }),
    });
    const { proc, child } = await f.launch();
    expect(proc.output()).toContain("read 5 false false false");
    const read = proc.localSessionRead;
    if (!read) throw Error("Missing read socket");
    expect(!!proc.localObservation).toBe(observe);
    const pending = once(read, "data", { signal: AbortSignal.timeout(2000) });
    read.write("probe");
    expect((await pending)[0].toString()).toBe("read:probe");
    read.destroy();
    await vi.waitFor(() => expect(proc.output()).toContain("read closed"));
    expect(child?.stdio[3]?.destroyed).toBe(false);
    if (observe) expect(proc.localObservation?.destroyed).toBe(false);
    expect(f.lifecycle.confirmExit).not.toHaveBeenCalled();
  },
);

it("disables inherited IPC and stops even if the daemon ignores reads", async () => {
  const { proc } = await (await fixture({ localReadPlacementId: placement }, true)).launch();
  expect(proc.output()).not.toContain("unexpected IPC");
  expect(proc.localSessionRead?.write(Buffer.alloc(4 * 1024 * 1024))).toBe(false);
  await proc.stop(2000);
  expect(proc.localSessionRead?.destroyed).toBe(true);
});

it.each([{ name: "other.agents" }, { env: {} }, { localReadPlacementId: randomUUID() }])(
  "rejects an unqualified read opt-in %j",
  async (overrides) => {
    const { proc } = await (
      await fixture({ localReadPlacementId: placement, ...overrides })
    ).launch();
    expect(proc.output()).toBe("ready\n");
    expect(proc.localSessionRead).toBeUndefined();
  },
);

it.each(["hostLifecycle", "verifyBeforeSpawn"] as const)("requires %s for reads", async (key) => {
  const f = await fixture({ localReadPlacementId: placement });
  delete f.req[key];
  const { proc } = await f.launch();
  expect(proc.output()).toBe("ready\n");
  expect(proc.localSessionRead).toBeUndefined();
});
