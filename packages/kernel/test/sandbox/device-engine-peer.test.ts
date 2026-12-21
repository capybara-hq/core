import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startEnginePeerProbe } from "../../src/extensions/isolated/engine-peer-probe.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { startDeviceEngineGuard } from "../../src/sandbox/device-engine-guard/guard.js";
import { exchangePeerProbe } from "../../src/sandbox/device-engine-guard/peer.js";
import {
  DeviceEnginePairings,
  type EnginePairing,
} from "../../src/sandbox/device-engine-pairing/pairings.js";
import { DeviceEngineRoutes } from "../../src/sandbox/device-engine-pairing/routes.js";
import {
  type DockerProfile,
  dockerContainerBody,
  dockerNames,
} from "../../src/sandbox/provider-transports/docker.js";
import {
  CONTAINER_CREATE,
  connectRaw,
  DEVICE_ID,
  DEVICE_NETWORK,
  defaultInfo,
  EGRESS_CREATE,
  EGRESS_IMAGE,
  jsonReply,
  profileCreate,
  SANDBOX_IMAGE,
  shortTmp,
  startFakeEngine,
  startProxyRelay,
  TEST_CALLER_SECRET,
} from "./device-engine-fakes.js";
import { startDockerSim } from "./docker-engine-sim.js";

const ID_D = "0d0d0d0d-1111-4222-8333-444455556666";
const ID_I = "1a1a1a1a-1111-4222-8333-444455556666";
/** The isolation Engine socket's expected owner: the test process (production: root, the docker gid). */
const ENGINE_OWNER = {
  engineGid: process.getgid?.() ?? 0,
  engineOwnerUid: process.getuid?.() ?? 0,
};
const DEPLOYMENT = "7e57e57e-aaaa-4bbb-8ccc-dddddddddddd";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(path: string, onSocket: (socket: Socket) => void) {
  const live = new Set<Socket>();
  const server: Server = createServer((socket) => {
    live.add(socket);
    socket.once("close", () => live.delete(socket));
    socket.on("error", () => socket.destroy());
    onSocket(socket);
  });
  server.listen(path);
  await once(server, "listening");
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of live) socket.destroy();
        server.close(() => resolve());
      }),
  );
}

/**
 * The paired lab: device Engine D behind the device guard, isolation Engine I behind the probe.
 * `sameDaemon` points the probe at D; `ownKey` gives the probe its own key file.
 */
async function lab(
  options: {
    runtime?: "runsc";
    sameDaemon?: boolean;
    ownKey?: boolean;
    probe?: "none" | "custom";
  } = {},
) {
  const tmp = await shortTmp();
  cleanups.push(tmp.remove);
  const d = await startFakeEngine(tmp.dir, "d", ID_D);
  cleanups.push(d.close);
  const i = options.sameDaemon ? d : await startFakeEngine(tmp.dir, "i", ID_I);
  if (!options.sameDaemon) cleanups.push(i.close);
  const keyPath = join(tmp.dir, "k");
  const probeKey = options.ownKey ? join(tmp.dir, "k2") : keyPath;
  if (options.ownKey) await writeFile(probeKey, randomBytes(32), { mode: 0o440 });
  const probeSocket = join(tmp.dir, "p");
  const guard = await startDeviceEngineGuard({
    listen: join(tmp.dir, "g"),
    engineSocket: d.path,
    engineGid: process.getgid?.() ?? 0,
    engineOwnerUid: process.getuid?.() ?? 0,
    keyPath,
    deploymentId: DEPLOYMENT,
    callerSecret: TEST_CALLER_SECRET,
    images: { sandbox: SANDBOX_IMAGE, egress: EGRESS_IMAGE },
    probeSocket,
    deadlines: { attestMs: 2_000, probeMs: 300 },
    allowMissingSourceForTests: true,
  });
  cleanups.push(guard.close);
  if (!options.probe) {
    const probe = await startEnginePeerProbe({
      ...ENGINE_OWNER,
      listen: probeSocket,
      engineSocket: i.path,
      keyPath: probeKey,
      runtime: options.runtime ?? "userns",
    });
    cleanups.push(probe.close);
  }
  return { tmp, d, i, keyPath, probeSocket, connect: () => connectRaw(join(tmp.dir, "g")) };
}

async function attest(env: Awaited<ReturnType<typeof lab>>) {
  const client = await env.connect();
  cleanups.push(async () => client.destroy());
  const answer = await client.attest();
  return { client, answer };
}

async function refusedWith(env: Awaited<ReturnType<typeof lab>>, reason: string) {
  const { client, answer } = await attest(env);
  expect(answer.status).toBe(403);
  expect(answer.json().reason).toBe(reason);
  await client.closed;
  expect(env.d.business()).toEqual([]);
}

const sharedInfo = {
  ...defaultInfo(ID_D),
  OSType: "linux",
  CpuCfsQuota: true,
  CpuCfsPeriod: true,
  MemoryLimit: true,
  SwapLimit: true,
  PidsLimit: true,
};
const withoutArmor = {
  ...sharedInfo,
  SecurityOptions: ["name=seccomp,profile=builtin", "name=cgroupns"],
};

describe("the paired attest", () => {
  it("attests when the probe proves the same key and a distinct Engine", async () => {
    const env = await lab();
    const { client, answer } = await attest(env);
    expect(answer.status).toBe(200);
    expect(answer.json()).toMatchObject({ mode: "paired", peerDistinct: true });
    expect(answer.text).not.toContain(ID_I);
    expect((await client.send("GET", "/v1.44/version")).status).toBe(200);
    expect(env.i.requests.map((r) => r.path)).toEqual(["/v1.44/info"]);
  });

  it("refuses a distinct peer without AppArmor even with runsc on both Engines", async () => {
    const env = await lab({ runtime: "runsc" });
    env.d.info = withoutArmor;
    env.i.info = { ...withoutArmor, ID: ID_I };
    await refusedWith(env, "facts_missing");
  });

  it("invalidates a shared connection when the peer loses exact proof", async () => {
    const env = await lab({ sameDaemon: true, runtime: "runsc" });
    env.d.info = withoutArmor;
    const { client, answer } = await attest(env);
    expect(answer.status).toBe(200);
    env.d.info = { ...withoutArmor, MemoryLimit: false };
    expect((await client.attest()).status).toBe(403);
    await client.closed;
    expect(env.d.business()).toEqual([]);
  });

  it.each([
    { PidsLimit: false },
    { CpuCfsPeriod: false },
    { SwapLimit: false },
    { CpuCfsQuota: false },
    { SecurityOptions: ["name=seccomp,profile=builtin", "name=selinux"] },
    { Runtimes: { runsc: { path: "runsc", runtimeArgs: ["--oci-seccomp", "--debug"] } } },
  ])("refuses incomplete shared evidence without AppArmor: %j", async (change) => {
    const env = await lab({ sameDaemon: true, runtime: "runsc" });
    env.d.info = { ...withoutArmor, ...change };
    await refusedWith(env, "peer_invalid");
  });

  it.each([true, false])(
    "attests the shared runsc Engine without admitting runc (AppArmor %s)",
    async (apparmor) => {
      const env = await lab({ sameDaemon: true, runtime: "runsc" });
      env.d.info = apparmor ? sharedInfo : withoutArmor;
      const { client, answer } = await attest(env);
      expect(answer.status).toBe(200);
      expect(answer.json()).toMatchObject({
        mode: "paired",
        peerDistinct: false,
        peerSharedRunsc: true,
        apparmor,
        runsc: true,
      });
      expect(answer.text).not.toContain(ID_D);
      expect((await attest(env)).answer.json().engineTag).toBe(answer.json().engineTag);
      const accepted = await client.send("POST", CONTAINER_CREATE, {
        body: JSON.stringify(profileCreate({ Runtime: "runsc" })),
      });
      expect(accepted.status).toBe(201);
      const create = await client.send("POST", CONTAINER_CREATE, {
        body: JSON.stringify(profileCreate({ Runtime: "runc" })),
      });
      expect(create.status).toBe(403);
      expect(create.json().reason).toBe("runtime_refused");
      expect(env.d.business()).toHaveLength(1);
    },
  );

  it.each([true, false])(
    "stops only the historical runc target after shared promotion (AppArmor %s)",
    async (apparmor) => {
      const env = await lab({ sameDaemon: true, runtime: "runsc" });
      env.d.info = apparmor ? sharedInfo : withoutArmor;
      const relay = await startProxyRelay(join(env.tmp.dir, "g"));
      cleanups.push(relay.close);
      const signal = new AbortController().signal;
      const { answer } = await attest(env);
      const row: EnginePairing = {
        singleton: true,
        deployment_id: DEPLOYMENT,
        engine_id: randomUUID(),
        engine_tag: String(answer.json().engineTag),
        mode: "device-only",
        generation: 1,
        enrolled_by: "system",
        enrolled_at: new Date(),
      };
      // Stub the pairing store, keeping the production decision in forAttest.
      const pairings: DeviceEnginePairings = Object.create(DeviceEnginePairings.prototype);
      pairings.read = async () => ({ ...row });
      pairings.raiseToPaired = async (measured) => {
        expect(measured.engineTag).toBe(row.engine_tag);
        row.mode = "paired";
        return { ...row };
      };
      const config = Object.assign(Object.create(KernelConfigService.prototype), {
        get: () => ({
          deployment: { id: DEPLOYMENT },
          sandbox: {
            engineGuard: { callerSecret: TEST_CALLER_SECRET },
            dockerEngine: { url: relay.url },
          },
        }),
      });
      const routes = new DeviceEngineRoutes(pairings, config, () => true);
      const profile: DockerProfile = {
        identity: {
          orgId: "org",
          deviceId: DEVICE_ID,
          generation: randomUUID(),
          provider: "device-docker",
          deploymentId: DEPLOYMENT,
          engineId: row.engine_id,
          resourceId: "f".repeat(64),
          allocationId: randomUUID(),
          role: "instance",
          fence: "9",
        },
        fileSystem: { allocationId: randomUUID() },
        image: SANDBOX_IMAGE,
        egressImage: EGRESS_IMAGE,
        agentDigest: "d".repeat(64),
        runtime: "runc",
        memory: 536870912,
        nanoCpus: 1_000_000_000,
        diskMb: 1024,
        egress: { network: "cap-sandbox", deniedCidrs: [], refuseOpenNetwork: false },
      };
      const sim = startDockerSim(env.d, profile.agentDigest);
      const name = dockerNames(DEVICE_ID, profile.identity.generation).container;
      const body = dockerContainerBody(profile);
      sim.containers.set(name, { name, id: profile.identity.resourceId, body, status: "running" });
      const opened = await routes.open({
        placement: { kind: "isolated" },
        images: { sandbox: SANDBOX_IMAGE, egress: EGRESS_IMAGE },
        deviceId: DEVICE_ID,
        egressNetwork: "cap-sandbox",
        bind: async () => true,
        secret: () => "",
        signal,
      });
      try {
        expect((await opened.route.attest(signal)).runtime).toBe("runsc");
      } finally {
        opened.close();
      }
      expect(row.mode).toBe("paired");
      const tags = ["01912345-0000-7000-8000-000000000001"];
      const stop = (target: DockerProfile) =>
        withOrgScope("org", () => routes.stopLaunches(target, tags, signal, async () => {}));
      await expect(stop(profile)).resolves.toBeUndefined();
      const commands = env.d
        .business()
        .filter((r) => r.method === "POST" && r.path.endsWith("/exec"));
      expect(commands.map((r) => JSON.parse(r.body.toString()).Cmd)).toEqual([
        ["/opt/cap/supervisor", "kill", ...tags],
      ]);
      env.d.requests.length = 0;
      for (const mismatch of [
        { runtime: "runsc" as const },
        { memory: profile.memory * 2 },
        { identity: { ...profile.identity, allocationId: randomUUID() } },
        { identity: { ...profile.identity, resourceId: "e".repeat(64) } },
      ]) {
        await expect(stop({ ...profile, ...mismatch })).rejects.toThrow();
      }
      expect(env.d.business().every((r) => r.method === "GET")).toBe(true);
      env.d.requests.length = 0;
      env.d.info = { ...(apparmor ? sharedInfo : withoutArmor), Runtimes: {} };
      await expect(stop(profile)).rejects.toThrow();
      expect(env.d.business()).toEqual([]);
    },
  );

  it.each([sharedInfo, withoutArmor])(
    "requires fresh exact runsc evidence from each side independently %#",
    async (info) => {
      const env = await lab({ sameDaemon: true, runtime: "runsc" });
      const loose = {
        ...info,
        Runtimes: { runsc: { path: "runsc", runtimeArgs: ["--oci-seccomp", "--debug"] } },
      };
      const readings = [loose, info, info, loose];
      env.d.reply = (req) =>
        req.path === "/v1.44/info" ? jsonReply(200, readings.shift()) : undefined;
      await refusedWith(env, "peer_same_engine");
      await refusedWith(env, "peer_invalid");
      expect(readings).toHaveLength(0);
    },
  );

  it("rejects a runsc proof signed with another key on the shared daemon", async () => {
    const env = await lab({ sameDaemon: true, runtime: "runsc", ownKey: true });
    env.d.info = sharedInfo;
    await refusedWith(env, "peer_key_mismatch");
  });

  it.each([sharedInfo, withoutArmor])(
    "refuses a shared Engine on a userns guard even if runsc is registered %#",
    async (info) => {
      const env = await lab({ sameDaemon: true });
      env.d.info = info;
      await refusedWith(env, "peer_same_engine");
    },
  );

  it("refuses with zero forwarded when D and I are one daemon", async () => {
    const env = await lab({ sameDaemon: true });
    await refusedWith(env, "peer_same_engine");
  });

  it("refuses at kc when the two guards hold different keys, even with D = I", async () => {
    const env = await lab({ sameDaemon: true, ownKey: true });
    await refusedWith(env, "peer_key_mismatch");
  });

  it.each([false, true])(
    "refuses a replayed answer for another nonce (shared without AppArmor %s)",
    async (shared) => {
      const env = await lab({ probe: "custom", sameDaemon: shared });
      if (shared) env.d.info = withoutArmor;
      const real = join(env.tmp.dir, "real");
      const probe = await startEnginePeerProbe({
        ...ENGINE_OWNER,
        listen: real,
        runtime: shared ? "runsc" : "userns",
        engineSocket: env.i.path,
        keyPath: env.keyPath,
      });
      cleanups.push(probe.close);
      const recorded = await exchangePeerProbe(real, randomBytes(32), 1_000);
      expect(recorded).toHaveLength(64);
      await listen(env.probeSocket, (socket) => {
        socket.once("data", () => socket.end(recorded));
      });
      await refusedWith(env, "peer_key_mismatch");
    },
  );

  it("refuses when the configured probe socket has no listener", async () => {
    const env = await lab({ probe: "none" });
    await refusedWith(env, "peer_missing");
  });

  it("refuses when the peer never answers", async () => {
    const env = await lab({ probe: "custom" });
    await listen(env.probeSocket, () => {});
    await refusedWith(env, "peer_timeout");
  });

  it.each([
    ["a short answer", 63],
    ["a long answer", 65],
    ["no answer before close", 0],
  ])("refuses %s", async (_name, size) => {
    const env = await lab({ probe: "custom" });
    await listen(env.probeSocket, (socket) => {
      socket.once("data", () => socket.end(Buffer.alloc(size, 1)));
    });
    await refusedWith(env, "peer_invalid");
  });

  it("refuses while the isolation side cannot read K", async () => {
    const env = await lab({ probe: "custom" });
    const probe = await startEnginePeerProbe({
      ...ENGINE_OWNER,
      listen: env.probeSocket,
      engineSocket: env.i.path,
      keyPath: join(env.tmp.dir, "absent"),
    });
    cleanups.push(probe.close);
    await refusedWith(env, "peer_invalid");
    expect(env.i.requests).toEqual([]);
  });

  it("refuses while the device side's K is missing", async () => {
    const env = await lab();
    await rm(env.keyPath);
    await refusedWith(env, "key_missing");
  });
});

describe("container creates in paired mode", () => {
  const network = {
    Driver: "bridge",
    Internal: true,
    EnableIPv6: false,
    Options: { "com.docker.network.bridge.inhibit_ipv4": "true" },
    Labels: { "dev.capybara.owner": "kernel" },
  };
  async function create(hostConfig: Record<string, unknown>, image: string, shared = false) {
    const env = await lab(shared ? { sameDaemon: true, runtime: "runsc" } : {});
    if (shared) env.d.info = withoutArmor;
    // the device's internal network and the egress network (C4b): each create joins its own
    env.d.networks.set(DEVICE_NETWORK, network);
    env.d.networks.set("cap-sandbox", {
      ...network,
      Internal: false,
      Options: { "com.docker.network.bridge.enable_icc": "false" },
    });
    const { client, answer } = await attest(env);
    expect(answer.status).toBe(200);
    const egress = image === EGRESS_IMAGE;
    const created = await client.send("POST", egress ? EGRESS_CREATE : CONTAINER_CREATE, {
      body: JSON.stringify(
        profileCreate(
          { ...(!egress && { NetworkMode: DEVICE_NETWORK }), Runtime: undefined, ...hostConfig },
          { Image: image },
        ),
      ),
    });
    return {
      created,
      creates: env.d.requests.filter((r) => r.path.startsWith("/v1.44/containers/create")),
    };
  }

  it.each([SANDBOX_IMAGE, EGRESS_IMAGE])(
    "forces runsc for %s on a shared Engine without AppArmor",
    async (image) => {
      const good = await create({ Runtime: "runsc" }, image, true);
      expect(good.created.status).toBe(201);
      const bad = await create({ Runtime: "runc" }, image, true);
      expect(bad.created.status).toBe(403);
      expect(bad.creates).toEqual([]);
    },
  );

  it.each([
    ["the sandbox image", SANDBOX_IMAGE],
    ["the egress image", EGRESS_IMAGE],
  ])("forwards %s under runsc", async (_name, image) => {
    const { created, creates } = await create({ Runtime: "runsc" }, image);
    expect(created.status).toBe(201);
    expect(creates).toHaveLength(1);
  });

  it.each([
    ["runc", { Runtime: "runc" }, SANDBOX_IMAGE, "runtime_refused"],
    ["a missing Runtime", {}, SANDBOX_IMAGE, "runtime_refused"],
    [
      "a tag reference",
      { Runtime: "runsc" },
      "ghcr.io/capybara-hq/capybara-sandbox:latest",
      "image_refused",
    ],
    [
      "an unpinned digest",
      { Runtime: "runsc" },
      `ghcr.io/capybara-hq/capybara-sandbox@sha256:${"f".repeat(64)}`,
      "image_refused",
    ],
  ])("refuses %s", async (_name, hostConfig, image, reason) => {
    const { created, creates } = await create(hostConfig, image);
    expect(created.status).toBe(403);
    expect(created.json().reason).toBe(reason);
    expect(creates).toEqual([]);
  });
});

describe("the isolation guard's probe", () => {
  async function probeLab(
    maxConcurrent?: number,
    overrides: Partial<Parameters<typeof startEnginePeerProbe>[0]> = {},
    prepare?: (engine: string) => Promise<void>,
  ) {
    const tmp = await shortTmp();
    cleanups.push(tmp.remove);
    const i = await startFakeEngine(tmp.dir, "i", ID_I);
    cleanups.push(i.close);
    const keyPath = join(tmp.dir, "k");
    await writeFile(keyPath, randomBytes(32), { mode: 0o440 });
    const listenPath = join(tmp.dir, "p");
    await prepare?.(i.path);
    const probe = await startEnginePeerProbe({
      ...ENGINE_OWNER,
      listen: listenPath,
      engineSocket: i.path,
      keyPath,
      ...(maxConcurrent !== undefined && { maxConcurrent }),
      deadlineMs: 300,
      ...overrides,
    });
    cleanups.push(probe.close);
    return { i, listenPath, probe, keyPath };
  }

  async function raw(path: string, bytes: Buffer) {
    const socket = createConnection(path);
    socket.on("error", () => socket.destroy());
    await once(socket, "connect");
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.write(bytes);
    await closed;
    return Buffer.concat(chunks);
  }

  it("answers a 32-byte nonce with 64 bytes on a fresh Engine connection each time", async () => {
    const env = await probeLab();
    expect(await raw(env.listenPath, randomBytes(32))).toHaveLength(64);
    expect(await raw(env.listenPath, randomBytes(32))).toHaveLength(64);
    expect(env.i.connections).toBe(2);
  });

  it.each([
    ["a long nonce", 33],
    ["a short nonce followed by close", 31],
  ])("answers nothing to %s", async (_name, size) => {
    const env = await probeLab();
    const socket = createConnection(env.listenPath);
    await once(socket, "connect");
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    if (size < 32) socket.end(Buffer.alloc(size));
    else socket.write(Buffer.alloc(size));
    await once(socket, "close");
    expect(Buffer.concat(chunks)).toHaveLength(0);
    expect(env.i.connections).toBe(0);
  });

  it("answers nothing when I's /info is ambiguous", async () => {
    const env = await probeLab();
    env.i.reply = (r) =>
      r.path === "/v1.44/info" ? jsonReply(200, `{"ID":"${ID_I}","ID":"${ID_I}"}`) : undefined;
    expect(await raw(env.listenPath, randomBytes(32))).toHaveLength(0);
  });

  it("listens with mode 0660", async () => {
    const env = await probeLab();
    expect((await stat(env.listenPath)).mode & 0o777).toBe(0o660);
  });

  it.each([
    ["a regular file", async (engine: string) => ({ engineSocket: `${engine}.file` }), true],
    [
      "a socket writable by others",
      async (engine: string) => {
        await chmod(engine, 0o777);
        return {};
      },
      false,
    ],
    ["the wrong owner", async () => ({ engineOwnerUid: ENGINE_OWNER.engineOwnerUid + 1 }), false],
    ["the wrong group", async () => ({ engineGid: ENGINE_OWNER.engineGid + 1 }), false],
  ])("answers nothing and never connects when I's socket is %s", async (_name, change, file) => {
    let overrides: Partial<Parameters<typeof startEnginePeerProbe>[0]> = {};
    const env = await probeLab(undefined, {}, async (engine) => {
      if (file) await writeFile(`${engine}.file`, "");
      overrides = await change(engine);
    });
    await env.probe.close();
    const probe = await startEnginePeerProbe({
      ...ENGINE_OWNER,
      listen: `${env.listenPath}2`,
      engineSocket: env.i.path,
      keyPath: env.keyPath,
      deadlineMs: 300,
      ...overrides,
    });
    cleanups.push(probe.close);
    expect(await raw(`${env.listenPath}2`, randomBytes(32))).toHaveLength(0);
    expect(env.i.connections).toBe(0);
  });

  it("closes probes over the concurrency cap without answering", async () => {
    const env = await probeLab(2);
    const held = await Promise.all(
      [0, 1].map(async () => {
        const socket = createConnection(env.listenPath);
        socket.on("error", () => socket.destroy());
        await once(socket, "connect");
        return socket;
      }),
    );
    await env.probe.waitForActive(2);
    expect(await raw(env.listenPath, randomBytes(32))).toHaveLength(0);
    for (const socket of held) socket.destroy();
  });
});
