import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createSocketServer, type Server as NetServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { guardCapacity } from "../../src/extensions/isolated/engine-admission.js";
import {
  EXTENSION_ENGINE_OWNER_HEADER,
  rpcStageName,
  SANDBOX_LABEL,
} from "../../src/extensions/isolated/engine-policy.js";
import { createEngineProxy } from "../../src/extensions/isolated/engine-proxy.js";
import { packPackageTgz } from "../../src/packages/tgz.js";

const IMAGE = `sha256:${"a".repeat(64)}`;
const OWNER = "b".repeat(64);
const OWNER_HASH = createHash("sha256").update(OWNER).digest("hex");
const INVENTORY_PATH = `/v1.44/containers/json?${new URLSearchParams({
  all: "true",
  filters: JSON.stringify({ label: [`${SANDBOX_LABEL}=1`] }),
})}`;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function closeServer(server: Server | NetServer) {
  if ("closeAllConnections" in server) server.closeAllConnections?.();
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

interface FakeEngineOptions {
  /** Container names currently present on this Engine instance. */
  containers: Set<string>;
  /** Optional gate that pauses inventory reads until released. */
  holdInventory?: () => Promise<void>;
  /** Optional gate that pauses a named container create until released. */
  holdCreate?: (name: string) => Promise<void>;
}

async function startEngine(socketPath: string, opts: FakeEngineOptions) {
  let seq = 0;
  let inventoryCalls = 0;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "";
    if (url === "/v1.44/info") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          OSType: "linux",
          CgroupDriver: "systemd",
          CgroupVersion: "2",
          SecurityOptions: ["name=seccomp,profile=builtin", "name=userns"],
          CpuCfsQuota: true,
          CpuCfsPeriod: true,
          MemoryLimit: true,
          SwapLimit: true,
          PidsLimit: true,
        }),
      );
      return;
    }
    if (url === INVENTORY_PATH) {
      inventoryCalls++;
      // Capture the container list at request arrival, then optionally pause before replying.
      const snapshot = [...opts.containers].map((name, i) => ({
        Id: String(i + 1).padStart(64, "0"),
        Names: [`/${name}`],
        ImageID: IMAGE,
        State: "running",
        Labels: { [SANDBOX_LABEL]: "1" },
      }));
      if (opts.holdInventory) await opts.holdInventory();
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(snapshot));
      return;
    }
    if (req.method === "POST" && url.startsWith("/v1.44/containers/create?name=")) {
      const name = url.slice("/v1.44/containers/create?name=".length);
      if (opts.holdCreate) await opts.holdCreate(name);
      opts.containers.add(name);
      const id = String(++seq).padStart(64, "0");
      res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ Id: id }));
      return;
    }
    if (req.method === "POST" && /^\/v1\.44\/containers\/[a-f0-9]{64}\/start$/.test(url)) {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(socketPath);
  await once(server, "listening");
  await chmod(socketPath, 0o660);
  return {
    server,
    inventoryCalls: () => inventoryCalls,
    close: () => closeServer(server),
  };
}

async function setupLab(maxSandboxes: number) {
  const root = await realpath(await mkdtemp("/tmp/cap-reconcile-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const socketDir = join(root, "socket");
  const stateDir = join(root, "state");
  const stageDir = join(stateDir, "stage");
  const bindsDir = join(stateDir, "binds");
  await Promise.all([
    mkdir(socketDir, { mode: 0o750 }),
    mkdir(stageDir, { recursive: true }),
    mkdir(bindsDir, { recursive: true }),
  ]);
  const socketPath = join(socketDir, "engine.sock");
  const archive = await packPackageTgz(new Map([["index.js", Buffer.from("ok")]]));
  const digest = createHash("sha256").update(archive).digest("hex");
  const capacity = guardCapacity(
    {
      EXTENSION_ENGINE_MAX_SANDBOXES: String(maxSandboxes),
      EXTENSION_ENGINE_MAX_CONCURRENT_LAUNCHES: "4",
    },
    { memTotal: 8 * 1024 ** 3, ncpu: 2 },
  );

  async function stageSandbox(name: string) {
    await writeFile(join(stageDir, `${name}.tgz`), archive);
    const rpcPath = join(stageDir, rpcStageName(OWNER_HASH, name));
    const rpc = createSocketServer().listen(rpcPath);
    await once(rpc, "listening");
    await chmod(rpcPath, 0o666);
    cleanups.push(() => closeServer(rpc));
  }

  return { root, socketPath, stateDir, bindsDir, digest, capacity, stageSandbox };
}

async function startGuard(
  lab: Awaited<ReturnType<typeof setupLab>>,
  logs: Record<string, unknown>[],
  onLog?: (entry: Record<string, unknown>) => void,
) {
  const info = await lstat(lab.socketPath);
  const guard = await createEngineProxy({
    socket: lab.socketPath,
    socketGid: info.gid,
    socketOwnerUid: info.uid,
    image: IMAGE,
    stateDirectory: lab.stateDir,
    capacity: lab.capacity,
    log: (entry) => {
      logs.push(entry);
      onLog?.(entry);
    },
  });
  guard.listen(0, "127.0.0.1");
  await once(guard, "listening");
  cleanups.push(() => closeServer(guard));
  const address = guard.address();
  if (!address || typeof address === "string") throw new Error("Missing guard listener");
  const base = `http://127.0.0.1:${address.port}/v1.44`;

  const launch = async (name: string) => {
    await lab.stageSandbox(name);
    return fetch(`${base}/containers/create?name=${name}`, {
      method: "POST",
      headers: {
        [EXTENSION_ENGINE_OWNER_HEADER]: OWNER,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        digest: lab.digest,
        incarnation: name.slice(-36),
        class: "standard",
        priority: "demand",
      }),
    });
  };
  const remove = (name: string) =>
    fetch(`${base}/containers/${name}?force=true&v=true`, {
      method: "DELETE",
      headers: { [EXTENSION_ENGINE_OWNER_HEADER]: OWNER },
    });
  const getInfo = () =>
    fetch(`${base}/info`, { headers: { [EXTENSION_ENGINE_OWNER_HEADER]: OWNER } });
  const budget = async () =>
    (await (
      await fetch(`${base}/capybara/budget`, {
        headers: { [EXTENSION_ENGINE_OWNER_HEADER]: OWNER },
      })
    ).json()) as { sandboxes: number; reservedBytes: number };

  return { guard, launch, remove, getInfo, budget };
}

describe("extension-engine-guard reservation reconciliation after Engine restart", () => {
  it("releases stale reservations and vaults for vanished containers after Engine restart and failed DELETE", async () => {
    const lab = await setupLab(1);
    const engine1 = await startEngine(lab.socketPath, { containers: new Set() });
    const logs: Record<string, unknown>[] = [];
    const guard = await startGuard(lab, logs);

    const s1 = "capybara-extension-11111111-1111-4111-8111-111111111111";
    const s2 = "capybara-extension-22222222-2222-4222-8222-222222222222";
    expect((await guard.launch(s1)).status).toBe(201);
    expect((await guard.budget()).sandboxes).toBe(1);
    const vault1 = join(lab.bindsDir, OWNER_HASH, s1);
    expect((await lstat(vault1)).isDirectory()).toBe(true);

    // Engine restarts; during downtime the kernel's DELETE fails with 502.
    await engine1.close();
    await rm(lab.socketPath, { force: true });
    expect((await guard.remove(s1)).status).toBe(502);

    // Engine comes back up without s1 (container no longer exists).
    const engine2 = await startEngine(lab.socketPath, { containers: new Set() });
    cleanups.push(engine2.close);

    // Reconnect through /info, then launch s2: stale reservation for s1 must be released.
    expect((await guard.getInfo()).status).toBe(200);
    expect((await guard.launch(s2)).status).toBe(201);
    expect((await guard.budget()).sandboxes).toBe(1);
    await expect(lstat(vault1)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      logs.some(
        (entry) =>
          entry.event === "sandbox_reservation_released" &&
          entry.reason === "engine_reconnected_container_absent",
      ),
    ).toBe(true);
  });

  it("reconciles stale reservations when a create is the very first request after Engine recovery", async () => {
    const lab = await setupLab(1);
    const engine1 = await startEngine(lab.socketPath, { containers: new Set() });
    const logs: Record<string, unknown>[] = [];
    const guard = await startGuard(lab, logs);

    const s1 = "capybara-extension-11111111-1111-4111-8111-111111111111";
    const s2 = "capybara-extension-22222222-2222-4222-8222-222222222222";
    expect((await guard.launch(s1)).status).toBe(201);

    await engine1.close();
    await rm(lab.socketPath, { force: true });
    expect((await guard.remove(s1)).status).toBe(502);

    const engine2 = await startEngine(lab.socketPath, { containers: new Set() });
    cleanups.push(engine2.close);

    // No /info call first: POST /containers/create arrives directly after Engine restart.
    expect((await guard.launch(s2)).status).toBe(201);
    expect((await guard.budget()).sandboxes).toBe(1);
  });

  it("never releases a surviving container or a launch started concurrently with recovery reconciliation", async () => {
    const lab = await setupLab(4);
    const sDead = "capybara-extension-11111111-1111-4111-8111-111111111111";
    const sAlive = "capybara-extension-22222222-2222-4222-8222-222222222222";
    const sRacing = "capybara-extension-33333333-3333-4333-8333-333333333333";
    const sInFlight = "capybara-extension-44444444-4444-4444-8444-444444444444";

    const engine1 = await startEngine(lab.socketPath, { containers: new Set() });
    const logs: Record<string, unknown>[] = [];
    let releasedDead!: () => void;
    const onDeadReleased = new Promise<void>((resolve) => {
      releasedDead = resolve;
    });
    const guard = await startGuard(lab, logs, (entry) => {
      if (
        entry.event === "sandbox_reservation_released" &&
        entry.reason === "engine_reconnected_container_absent"
      ) {
        releasedDead();
      }
    });

    expect((await guard.launch(sDead)).status).toBe(201);
    expect((await guard.launch(sAlive)).status).toBe(201);
    expect((await guard.budget()).sandboxes).toBe(2);

    await engine1.close();
    await rm(lab.socketPath, { force: true });
    expect((await guard.remove(sDead)).status).toBe(502);

    // Engine restarts with ONLY sAlive present; hold the recovery inventory response so two
    // concurrent launches race with it: sRacing completes BEFORE the stale inventory replies,
    // and sInFlight stays mid-create when the inventory replies.
    let inventoryStarted!: () => void;
    const onInventoryStarted = new Promise<void>((resolve) => {
      inventoryStarted = resolve;
    });
    let releaseInventory!: () => void;
    const inventoryGate = new Promise<void>((resolve) => {
      releaseInventory = resolve;
    });
    let inFlightArrived!: () => void;
    const onInFlightArrived = new Promise<void>((resolve) => {
      inFlightArrived = resolve;
    });
    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });

    const engine2 = await startEngine(lab.socketPath, {
      containers: new Set([sAlive]),
      holdInventory: async () => {
        inventoryStarted();
        await inventoryGate;
      },
      holdCreate: async (name) => {
        if (name === sInFlight) {
          inFlightArrived();
          await inFlightGate;
        }
      },
    });
    cleanups.push(engine2.close);

    // Trigger reconnect & recovery inventory query via /info.
    expect((await guard.getInfo()).status).toBe(200);
    await onInventoryStarted;

    // 1. sRacing starts AND finishes while the older inventory snapshot (containing only sAlive)
    // is still in flight.
    expect((await guard.launch(sRacing)).status).toBe(201);

    // 2. sInFlight starts and is paused inside Engine create while the inventory finishes.
    const inFlightPromise = guard.launch(sInFlight);
    await onInFlightArrived;

    // Release the stale inventory snapshot ([sAlive] only) and wait for the release event.
    releaseInventory();
    await onDeadReleased;
    const vaultDead = join(lab.bindsDir, OWNER_HASH, sDead);

    // Complete sInFlight after reconciliation has finished.
    releaseInFlight();
    expect((await inFlightPromise).status).toBe(201);

    // sDead was released; sAlive, sRacing, and sInFlight MUST ALL remain reserved with intact vaults!
    await expect(lstat(vaultDead)).rejects.toMatchObject({ code: "ENOENT" });
    for (const kept of [sAlive, sRacing, sInFlight]) {
      expect((await lstat(join(lab.bindsDir, OWNER_HASH, kept))).isDirectory(), kept).toBe(true);
    }
    expect((await guard.budget()).sandboxes).toBe(3);
  });
});
