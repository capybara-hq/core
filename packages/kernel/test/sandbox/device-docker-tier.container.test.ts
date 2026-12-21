import { randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeviceProvider, DeviceStream } from "@capybara-hq/plugin-sdk";
import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  deviceExecTag,
  isDeviceRequestNotSent,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { summarize } from "../../../testing/src/isolation-load/stats.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { createDb } from "../../src/db/pool.js";
import { stopBinding } from "../../src/devices/grant-lifecycle.js";
import { GrantRepair } from "../../src/devices/grant-repair.js";
import { GrantWorker } from "../../src/devices/grant-worker.js";
import type { DeviceWorkCall } from "../../src/extensions/isolated/codecs/device-arguments.js";
import { isolatedRevisionOf } from "../../src/extensions/isolated/cold-start.js";
import {
  inProcessDocker,
  withDockerRow,
} from "../../src/extensions/isolated/device-docker-host.js";
import * as dockerConfig from "../../src/extensions/isolated/docker-config.js";
import { startEnginePeerProbe } from "../../src/extensions/isolated/engine-peer-probe.js";
import { invokeIsolatedDevice } from "../../src/extensions/isolated/revision.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import * as createPolicy from "../../src/sandbox/device-engine-guard/create-body.js";
import * as engineWire from "../../src/sandbox/device-engine-guard/engine-wire.js";
import { startDeviceEngineGuard } from "../../src/sandbox/device-engine-guard/guard.js";
import {
  imagesReady,
  requiredFactsRefusal,
} from "../../src/sandbox/device-engine-pairing/attest-answer.js";
import {
  ENGINE_CALL_DEADLINE_MS,
  GuardConnection,
} from "../../src/sandbox/device-engine-pairing/connection.js";
import { DeviceEnginePairings } from "../../src/sandbox/device-engine-pairing/pairings.js";
import {
  DEVICE_ENGINE_TEST_SOURCE,
  DeviceEngineRoutes,
  type DockerRouteOptions,
  type EnginePlacement,
  MAX_AGENT_STDOUT,
  type OpenedDockerRoute,
} from "../../src/sandbox/device-engine-pairing/routes.js";
import { DockerAllocations } from "../../src/sandbox/docker-allocations.js";
import { mintStreamBinding } from "../../src/sandbox/stream-binding.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";
import { seedDevice } from "../helpers/sandbox.js";
import { seedConversation } from "../helpers/tool-fixtures.js";
import {
  CONTAINER_CREATE,
  connectRaw,
  DEVICE_ID,
  DEVICE_NETWORK,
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
import { liveKernels, liveProxy, restartTierInstance } from "./docker-tier-live.js";

const deploymentId = randomUUID();
const compose = await readFile(new URL("../../../../docker/compose.yaml", import.meta.url), "utf8");
function pin(name: string) {
  const ref = compose.split(`CAPYBARA_DEVICE_ENGINE_${name}_IMAGE:-`)[1]?.split("}")[0];
  if (!ref?.includes("@sha256:")) throw Error("Missing Compose image pin");
  return ref;
}
const images = {
  sandbox: process.env.CAPYBARA_TEST_C7_SANDBOX_IMAGE ?? pin("SANDBOX"),
  egress: pin("EGRESS"),
};

let live: Awaited<ReturnType<typeof liveKernels>> | undefined;
let backend: string;
let origin: string;
function kernel(index: number) {
  const k = kernels[index];
  if (!k) throw Error("Missing kernel replica");
  return k;
}
function point(index: number) {
  const entry = kernel(index)
    .app.get(ExtensionRegistry)
    .list("device-provider")
    .find((e) => e.plugin === "device-docker");
  const revision = isolatedRevisionOf(entry?.impl);
  if (!entry || !revision) throw Error("No isolated Docker revision");
  return { revision, impl: entry.impl as DeviceProvider };
}
const cleanup: (() => Promise<unknown>)[] = [];

const signal = new AbortController().signal;
const kernels: TestKernel[] = [];
let relay: Awaited<ReturnType<typeof startProxyRelay>>;
let d: Awaited<ReturnType<typeof startFakeEngine>>;
const guards = new Map<string, Awaited<ReturnType<typeof startDeviceEngineGuard>>>();
const local = (granted = true): EnginePlacement => ({
  kind: "device-only",
  runtime: "runc",
  noIsolationGranted: async () => granted,
});
const isolated: EnginePlacement = { kind: "isolated" };
function routes(index: number) {
  return kernel(index).app.get(DeviceEngineRoutes);
}
function pairing(index: number) {
  return kernel(index).app.get(DeviceEnginePairings);
}
const db = () => kernel(0).app.get(KernelDb).db;
const audit = () =>
  asPlatform("C7 reads enrollment", () =>
    db()
      .selectFrom("audit_events")
      .select("action")
      .where("action", "like", "device_engine.%")
      .execute(),
  );
const open = (index: number, placement: EnginePlacement) =>
  routes(index).open({
    placement,
    images,
    deviceId: DEVICE_ID,
    egressNetwork: "cap-sandbox",
    bind: async () => true,
    secret: () => "registry",
    signal,
  });
let dir: string;
function target(name: string) {
  backend = join(dir, name);
  if (!liveSocket) relay.target(backend);
}
async function raw(name: string) {
  const socket = await connectRaw(join(dir, name));
  return socket;
}
beforeAll(async () => {
  const tmp = await shortTmp();
  dir = tmp.dir;
  cleanup.push(tmp.remove);
  d = await startFakeEngine(dir, "d", randomUUID());
  const peer = await startFakeEngine(dir, "i", randomUUID());
  cleanup.push(d.close, peer.close);
  const keyPath = join(dir, "key");
  const other = join(dir, "other");
  await writeFile(other, randomBytes(32), { mode: 0o440 });
  const owner = async (engineSocket: string) => {
    const { gid, uid } = await stat(engineSocket);
    return { engineSocket, engineGid: gid, engineOwnerUid: uid };
  };
  const real = process.env.CAPYBARA_TEST_C7_ISOLATION_SOCKET;
  const engine = real ? "/var/run/docker.sock" : d.path;
  for (const [name, probeEngine] of [
    ["local", undefined],
    ["paired", real ?? peer.path],
    ["same", engine],
    ["different", engine],
    ["fixture", peer.path],
    ["enrollment", peer.path],
  ] as const) {
    const probeSocket = join(dir, `${name}-p`);
    const fixture = name === "fixture" || name === "enrollment";
    const guard = await startDeviceEngineGuard({
      ...(await owner(fixture ? d.path : engine)),
      keyPath,
      listen: join(dir, name),
      deploymentId,
      callerSecret: TEST_CALLER_SECRET,
      images: fixture ? { sandbox: SANDBOX_IMAGE, egress: EGRESS_IMAGE } : images,
      ...(probeEngine && { probeSocket }),
      limits: { connections: 8, perSource: 4, attestBurst: 1024 },
      allowMissingSourceForTests: !real && name !== "enrollment",
    });
    guards.set(name, guard);
    cleanup.push(guard.close);
    if (probeEngine) {
      const probe = await startEnginePeerProbe({
        ...(await owner(probeEngine)),
        keyPath: name === "different" ? other : keyPath,
        listen: probeSocket,
      });
      cleanup.push(probe.close);
    }
  }
  if (real) {
    backend = join(dir, "paired");
    origin = await liveProxy(dir, cleanup, () => backend);
    live = await liveKernels(
      real,
      dir,
      cleanup,
      {
        deployment: { id: deploymentId },
        sandbox: {
          engineGuard: { callerSecret: TEST_CALLER_SECRET },
          dockerEngine: { url: origin },
        },
      },
      images,
    );
    adminUrl = live.adminUrl;
    kernels.push(...live.kernels);
    return;
  }
  relay = await startProxyRelay(join(dir, "paired"));
  cleanup.push(relay.close);
  origin = relay.url;
  const pg = await startTestPostgres();
  adminUrl = pg.url;
  cleanup.push(() => pg.stop());
  const redis = await startTestRedis();
  cleanup.push(() => redis.stop());
  for (let i = 0; i < 2; i++) {
    const config = KernelConfigSchema.parse({
      db: { url: pg.url, poolMax: 5 },
      redis: { url: redis.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      deployment: { id: deploymentId },
      sandbox: {
        engineGuard: { callerSecret: TEST_CALLER_SECRET },
        dockerEngine: { url: relay.url },
      },
    });
    const k = await startKernel(config, {
      overrides: [{ provide: DEVICE_ENGINE_TEST_SOURCE, useValue: () => true }],
    });
    kernels.push(k);
    cleanup.push(() => k.close());
  }
});
afterAll(async () => {
  const errors: unknown[] = [];
  for (const close of cleanup.reverse()) {
    try {
      await close();
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length) throw new AggregateError(errors, "Docker tier cleanup failed");
});
beforeEach(async () => {
  target("paired");
  d.requests.length = 0;
  d.networks.clear();
  d.reply = undefined;
  d.tunnel = undefined;
  d.images = new Set([SANDBOX_IMAGE, EGRESS_IMAGE, images.sandbox, images.egress]);
  await asPlatform("C7 reset", async () => {
    await db().deleteFrom("devices").where("provider", "=", "device-docker").execute();
    await db().deleteFrom("device_engine_pairings").execute();
    await db().deleteFrom("audit_events").where("action", "like", "device_engine.%").execute();
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  relay?.cut();
});

it("keeps the paired runc adapter private to this test", async () => {
  const root = fileURLToPath(new URL("../../src/", import.meta.url));
  for (const name of await readdir(root, { recursive: true })) {
    if (!name.endsWith(".ts")) continue;
    const source = await readFile(join(root, name), "utf8");
    expect(source, name).not.toContain("device-docker-tier.container");
  }
});
it("production config refuses isolated runc", () => {
  expect(() => dockerConfig.reviewedDockerConfig({ runtime: "runc" }, "isolated")).toThrow(
    "requires runsc",
  );
});
it("production route requires runsc on a paired placement", async () => {
  target("fixture");
  const info = d.info;
  try {
    d.info = { ...(info as object), Runtimes: { runc: { path: "runc" } } };
    await expect(open(0, isolated)).rejects.toMatchObject({
      details: [{ reason: "runsc_missing" }],
    });
    expect(d.business()).toEqual([]);
  } finally {
    d.info = info;
  }
});
it("production guard refuses a paired runc create", () => {
  expect(() =>
    createPolicy.checkCreateFields(profileCreate({ Runtime: "runc" }), {
      paired: true,
      images: [SANDBOX_IMAGE, EGRESS_IMAGE],
      egressImage: EGRESS_IMAGE,
      name: `cap-device-${DEVICE_ID}-g1`,
      maxima: createPolicy.DEFAULT_SANDBOX_MAXIMA,
    }),
  ).toThrow("runtime_refused");
});

it("T1c races two kernels through the first enrollment with one audit", async () => {
  const answers = await Promise.all([routes(0).measure(signal), routes(1).measure(signal)]);
  const [a, b] = await Promise.all(
    answers.map((answer, i) => pairing(i).forAttest(answer, "paired")),
  );
  expect(a?.engine_id).toBeTruthy();
  expect(a?.engine_id).toBe(b?.engine_id);
  expect(await db().selectFrom("device_engine_pairings").selectAll().execute()).toHaveLength(1);
  expect(await audit()).toHaveLength(1);
});
it("T1b raises the same enrollment once and refuses both downgrade attempts", async () => {
  target("local");
  const first = await open(0, local());
  first.close();
  const original = await pairing(0).read();
  target("paired");
  const answer = await routes(1).measure(signal);
  await expect(
    pairing(1).forAttest({ ...answer, engineTag: "a".repeat(64) }, "paired"),
  ).rejects.toMatchObject({ details: [{ reason: "tag_mismatch" }] });
  expect(await pairing(0).read()).toEqual(original);
  const raised = await pairing(1).forAttest(answer, "paired");
  expect(raised).toMatchObject({ mode: "paired", engine_id: original?.engine_id });
  expect((await audit()).filter((x) => x.action === "device_engine.mode_raised")).toHaveLength(1);
  target("local");
  await expect(open(0, local(false))).rejects.toMatchObject({
    details: [{ reason: "placement_refused" }],
  });
  const attempt = await open(0, local());
  try {
    await expect(attempt.route.attest(signal)).rejects.toMatchObject({
      details: [{ reason: "mode_mismatch" }],
    });
  } finally {
    attempt.close();
  }
  expect(await pairing(1).read()).toEqual(raised);
});
it.each([
  ["same", "peer_same_engine"],
  ["different", "peer_key_mismatch"],
])("T3 rejects the same Engine with %s keys", async (name, reason) => {
  const forwarded = vi.spyOn(engineWire, "requestHead");
  for (let i = 0; i < 2; i++) {
    const client = await raw(name);
    try {
      const answer = await client.attest({ "x-capybara-src": "127.0.0.1" });
      expect(answer.status).toBe(403);
      expect(answer.json().reason).toBe(reason);
    } finally {
      client.destroy();
    }
  }
  // The guard builds business request heads here. Its own Engine measurements
  // use the local function in engine-wire, so this also checks the Linux run.
  expect(forwarded).not.toHaveBeenCalled();
  expect(d.business()).toEqual([]);
});
it("T3c rejects business before attest", async () => {
  const forwarded = vi.spyOn(engineWire, "requestHead");
  const client = await raw("paired");
  try {
    expect(
      (await client.send("GET", "/v1.44/version", { headers: { "x-capybara-src": "127.0.0.1" } }))
        .status,
    ).toBe(403);
  } finally {
    client.destroy();
  }
  expect(forwarded).not.toHaveBeenCalled();
  expect(d.business()).toEqual([]);
});
it("T4 refuses a changed Engine until explicit enrollment, then proves the old resource gone", async () => {
  target("fixture");
  const first = await open(0, isolated);
  first.close();
  const original = d.info;
  try {
    d.info = { ...(original as object), ID: randomUUID() };
    const retry = await open(1, isolated);
    try {
      await expect(retry.route.attest(signal)).rejects.toMatchObject({
        code: "device.unavailable",
        details: [{ reason: "tag_mismatch" }],
      });
    } finally {
      retry.close();
    }
    expect(d.business()).toEqual([]);
    if (!liveSocket) relay.target(join(dir, "enrollment"), true);
    try {
      const measured = await routes(1).measure(signal);
      await pairing(1).reenroll(measured, deploymentId);
    } finally {
      target("fixture");
    }
    const next = await open(0, isolated);
    try {
      await next.route.attest(signal);
      const path = `/v1.44/containers/cap-device-${DEVICE_ID}-g1/json`;
      d.reply = (req) => (req.path === path ? jsonReply(404, { message: "gone" }) : undefined);
      const wire = { method: "GET", origin: next.route.origin, path, query: {}, headers: {} };
      await expect(next.route.send(JSON.stringify(wire), signal)).resolves.toEqual({ status: 404 });
    } finally {
      next.close();
    }
  } finally {
    d.info = original;
    d.reply = undefined;
  }
});
it("T5 reports a missing guard before sending work", async () => {
  const down = await startProxyRelay(join(dir, "absent"));
  await down.close();
  const e = await GuardConnection.open(new URL(down.url).origin, signal).catch(
    (error: unknown) => error,
  );
  expect(isDeviceRequestNotSent(e)).toBe(true);
});
it("T9 measures paired attest latency and refuses the next connection at the per-source cap", async () => {
  const guard = guards.get("paired");
  if (!guard) throw Error("No paired guard");
  await guard.waitForConnections(0);
  const times: number[] = [];
  for (let n = 0; n < 24; n++) {
    const start = performance.now();
    expect((await routes(n % 2).measure(signal)).peerDistinct).toBe(true);
    times.push(performance.now() - start);
  }
  await guard.waitForConnections(0);
  const clients: Awaited<ReturnType<typeof raw>>[] = [];
  try {
    for (let n = 0; n < 5; n++) {
      const client = await raw("paired");
      clients.push(client);
      const response = await client.challenge({ "x-capybara-src": "127.0.0.1" });
      expect(response.answer.status).toBe(n === 4 ? 403 : 200);
      if (n === 4) expect(response.answer.json().reason).toBe("source_cap");
    }
    console.info(
      liveSocket ? "C7 paired attest ms" : "C7 fixture attest ms",
      summarize(times),
      "connections admitted",
      clients.length - 1,
    );
  } finally {
    for (const c of clients) c.destroy();
  }
  await guard.waitForConnections(0);
});
it.each(["capybara_default", "capybara_sandbox", DEVICE_NETWORK])(
  "T11 refuses foreign or unlabelled network %s",
  async (network) => {
    const client = await raw("fixture");
    try {
      expect((await client.attest({ "x-capybara-src": "127.0.0.1" })).status).toBe(200);
      d.networks.set(DEVICE_NETWORK, {
        Driver: "bridge",
        Labels: {},
        Internal: true,
        EnableIPv6: false,
        Options: { "com.docker.network.bridge.inhibit_ipv4": "true" },
      });
      const body = profileCreate({ Runtime: "runsc", NetworkMode: network });
      const answer = await client.send("POST", CONTAINER_CREATE, {
        body: JSON.stringify(body),
        headers: { "x-capybara-src": "127.0.0.1" },
      });
      expect(answer.status).toBe(403);
      expect(answer.json().reason).toBe("network_refused");
      expect(d.business().filter((r) => r.method === "POST")).toHaveLength(0);
    } finally {
      client.destroy();
    }
  },
);

let adminUrl: string;
// Only this suite can pair runc. Keep the real caller challenge, peer probe, pairing,
// profile checks and exec tunnels. The production route independently requires runsc.
async function pairedRunc(index: number, o: DockerRouteOptions): Promise<OpenedDockerRoute> {
  let connection: GuardConnection | undefined;
  async function measure(active: AbortSignal) {
    connection ??= await GuardConnection.open(origin, active);
    const answer = await connection.attest(TEST_CALLER_SECRET, active);
    expect(requiredFactsRefusal(answer, { mode: "paired", runtime: "runc" })).toBeUndefined();
    const row = await pairing(index).forAttest(answer, "paired");
    expect(row).toMatchObject({
      mode: "paired",
      deployment_id: deploymentId,
      engine_tag: answer.engineTag,
    });
    expect(imagesReady(answer)).toBe(true);
    return row.engine_id;
  }
  function activeConnection() {
    if (!connection) throw Error("No attested connection");
    return connection;
  }
  const close = () => {
    connection?.close();
    connection = undefined;
  };
  try {
    const engineId = await measure(o.signal);
    return {
      runtime: "runc",
      close,
      isOpen: () => !!connection && !connection.closed,
      route: {
        engineId,
        deploymentId,
        origin,
        bind: o.bind,
        secret: o.secret,
        async attest(active) {
          expect(await measure(active)).toBe(engineId);
          return {
            engineId,
            deploymentId,
            origin,
            image: o.images.sandbox,
            runtime: "runc",
            imagesReady: true,
          };
        },
        async send(text, active) {
          const { path, method, query, body, headers } = JSON.parse(text);
          const suffix = Object.entries(query)
            .map(([k, v]) => `${k}=${v}`)
            .join("&");
          const response = await activeConnection().request(
            method,
            suffix ? `${path}?${suffix}` : path,
            {
              signal: active,
              headers: Object.entries(headers),
              deadlineMs: ENGINE_CALL_DEADLINE_MS,
              ...(body && { body: Buffer.from(JSON.stringify(body)) }),
            },
          );
          if (response.status === 404) return { status: 404 };
          expect(response.status, path).toBeGreaterThanOrEqual(200);
          expect(response.status, path).toBeLessThan(300);
          return response.body.length ? JSON.parse(response.body.toString()) : null;
        },
        async attach(text, stdin, active) {
          const { path, body, headers } = JSON.parse(text);
          try {
            return await activeConnection().upgrade(path, {
              signal: active,
              headers: Object.entries(headers),
              deadlineMs: ENGINE_CALL_DEADLINE_MS,
              body: Buffer.from(JSON.stringify(body)),
              stdin,
              maxStdout: MAX_AGENT_STDOUT,
            });
          } finally {
            close();
          }
        },
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

const tag = () => deviceExecTag(Date.now(), randomUUID());
const limits = { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 30 };
const rules = {
  writeRoots: "instance" as const,
  privateHosts: [],
  publicNetwork: { allowlist: ["example.com"] },
};
const fence = { token: 1 };
const path = "/workspace/AGENTS.md";
const bytes = Buffer.from("shared across replicas");
const liveSocket = process.env.CAPYBARA_TEST_C7_ISOLATION_SOCKET;
const realRuntime = async () => liveSocket && (await routes(0).measure(signal)).runsc;
for (const mode of ["device-only", "paired"] as const) {
  for (const runtime of ["runc", "runsc"] as const) {
    it(`T1 ${mode} ${runtime} runs the Docker lifecycle across two kernels`, async ({ skip }) => {
      if (runtime === "runsc" && !(await realRuntime())) {
        console.info("T1", mode, "not run: no runsc");
        return skip("not run: no runsc");
      }
      let paired = mode === "paired";
      let adapter = paired && runtime === "runc";
      function installRuncAdapter() {
        const review = dockerConfig.reviewedDockerConfig;
        vi.spyOn(dockerConfig, "reviewedDockerConfig").mockImplementation((v, placement) =>
          review(v, placement === "isolated" ? "device-only" : placement),
        );
        const check = createPolicy.checkCreateFields;
        vi.spyOn(createPolicy, "checkCreateFields").mockImplementation((body, policy) => {
          expect(policy.paired).toBe(true);
          expect(body).toMatchObject({ HostConfig: { Runtime: "runc" } });
          check(body, { ...policy, paired: false });
        });
      }
      if (adapter) installRuncAdapter();
      target(paired ? "paired" : "local");
      const measured = await routes(0).measure(signal);
      await pairing(0).forAttest(measured, mode);
      const rawDb = createDb(adminUrl, 2);
      try {
        const { orgId, accountId, conversationId } = live
          ? { ...live, conversationId: randomUUID() }
          : await seedConversation(rawDb);
        const provider = "device-docker";
        const deviceId = await seedDevice(rawDb, orgId, accountId, provider);
        const name = `cap-device-${deviceId}`;
        await withOrgScope(orgId, async () => {
          await db()
            .insertInto("device_instances")
            .values({
              org_id: orgId,
              device_id: deviceId,
              provider,
              generation: 1,
              status: "creating",
            })
            .execute();
          const update = () =>
            db()
              .updateTable("device_instances")
              .where("org_id", "=", orgId)
              .where("device_id", "=", deviceId);
          let failPin = false;
          let withdraw = () => {};
          let revision = 0;
          let delayedPin: ((value: string) => Promise<void>) | undefined;
          let interruptedAt = 0;
          let sim: ReturnType<typeof startDockerSim> | undefined;
          async function dispatch(
            index: number,
            call: DeviceWorkCall,
            interrupt?: "abort" | "revoke",
          ) {
            const controller = new AbortController();
            let granted = true;
            withdraw = () => {
              granted = false;
            };
            const opening = revision;
            const check = async () => {
              controller.signal.throwIfAborted();
              if (!granted) throw Error("C7 grant revoked");
              if (opening !== revision) throw Error("C7 revision withdrawn");
            };
            const base = {
              orgId,
              deviceId,
              provider,
              point: DEVICE_PROVIDER_EXTENSION_POINT,
              method: call.method,
              principal: { kind: "account", accountId, conversationId },
              ...(call.method === "openStream" && {
                stream: mintStreamBinding({
                  orgId,
                  accountId,
                  conversationId,
                  rootConversationId: conversationId,
                  deviceId,
                  provider,
                  service: call.args.target.service,
                  holdToken: "c7",
                  ticketHash: "a".repeat(64),
                  connectionId: "c7",
                  expiresAt: performance.now() + 30000,
                  maxBytes: 1024,
                  holdLive: async () => true,
                  connectionLive: () => true,
                }),
              }),
              holder: "c7",
              exclusive: true,
              revision: "c7",
              signal: controller.signal,
              parentDeadline: performance.now() + 60000,
              check,
              dispose: () => {},
            } as const;
            const allocations = kernel(index).app.get(DockerAllocations);
            const prepared = await allocations.prepare(
              base,
              call,
              { runtime, sandboxImage: images.sandbox },
              paired,
              false,
            );
            if (!prepared) throw Error("missing C7 allocation");
            const { deps, binding } = prepared;
            if (!liveSocket) {
              sim ??= startDockerSim(d, deps.profile.agentDigest);
              d.images = new Set([deps.profile.image, deps.profile.egressImage]);
            }
            if (failPin && call.method === "resume") {
              delayedPin = deps.verifiedIncarnation;
              deps.verifiedIncarnation = async () => {
                throw Error("pin unavailable");
              };
            }
            if (adapter) deps.open = (o) => pairedRunc(index, o);
            else if (paired) deps.open = (o) => routes(index).open({ ...o, placement: isolated });
            if (interrupt) {
              const open = deps.open;
              deps.open = async (options) => {
                const opened = await open(options);
                const attach = opened.route.attach;
                opened.route.attach = async (...args) => {
                  const response = await attach(...args);
                  // The foreground command has been accepted by the supervisor. Withdraw
                  // authority before the next status poll, keeping the tag for the other worker.
                  interruptedAt = performance.now();
                  if (interrupt === "abort") controller.abort();
                  else granted = false;
                  return response;
                };
                return opened;
              };
            }
            const child = live && paired ? point(index) : undefined;
            const bound = { ...base, ...binding, revision: child?.revision ?? base.revision };
            const result = child
              ? await withDockerRow(bound, deps, () =>
                  invokeIsolatedDevice(child.impl, bound, call),
                )
              : await inProcessDocker(deps, bound, call, async () => granted);
            await prepared.finish();
            return result;
          }
          expect(await dispatch(0, { method: "createFileSystem", args: { name, limits } })).toEqual(
            { id: name },
          );
          const fileSystem = { id: name };
          await update()
            .set({ fs_handle: JSON.stringify(fileSystem), fs_status: "ready" })
            .execute();
          const handle = (await dispatch(1, {
            method: "create",
            args: { name, limits, fileSystem, rules, fence },
          })) as { id: string };
          const h = { id: handle.id, networkFence: fence };
          await update()
            .set({
              handle: JSON.stringify(handle),
              status: "running",
              instance_limits: JSON.stringify({
                mode: "sandbox",
                network: { kind: "allowlist", hosts: ["example.com"] },
                networkGeneration: 1,
                docker: limits,
              }),
            })
            .execute();
          let afterDestroy: (() => Promise<void>) | undefined;
          try {
            const service = "demo.echo";
            const source = `
const path=process.env.CAPYBARA_SERVICE_SOCKET;
require("node:net").createServer(s=>{
 let b=Buffer.alloc(0),kind;
 s.on("error",()=>{});
 s.on("data",d=>{
   b=Buffer.concat([b,d]);
   while(b.length>=4 && b.length>=4+b.readUInt32BE()){
     const n=4+b.readUInt32BE(), m=b.subarray(0,n); b=b.subarray(n);
     if(!kind)kind=JSON.parse(m.subarray(4)).kind;
     else if(kind==="request")s.end(m);else s.write(m);
   }
 });
}).listen(path,()=>require("node:fs").chmodSync(path,0o600));`;
            for (const index of [0, 1]) {
              const spec = {
                name: service,
                entry: "main.js",
                args: [],
                runtime: "node" as const,
                files: { "main.js": Buffer.from(`${source} // ${index}`) },
              };
              expect(
                await dispatch(index, { method: "ensureService", args: { h, spec, rules } }),
              ).toMatchObject({ state: "running" });
            }
            const serviceArgs = { h, name: service };
            expect(await dispatch(0, { method: "serviceStatus", args: serviceArgs })).toMatchObject(
              { state: "running" },
            );
            if (sim) {
              const before = sim.frames.length;
              await expect(
                dispatch(0, {
                  method: "serviceStatus",
                  args: { ...serviceArgs, h: { ...h, networkFence: { token: 2 } } },
                }),
              ).rejects.toThrow();
              expect(sim.frames).toHaveLength(before);
            }
            const echoed = await dispatch(1, {
              method: "serviceRequest",
              args: { ...serviceArgs, body: bytes, timeoutMs: 10000 },
            });
            expect(Buffer.from(echoed as Uint8Array)).toEqual(bytes);
            const stream = (await dispatch(0, {
              method: "openStream",
              args: { h, target: { service } },
            })) as DeviceStream;
            try {
              await stream.send(bytes);
              expect(
                Buffer.from((await stream.messages[Symbol.asyncIterator]().next()).value),
              ).toEqual(bytes);
            } finally {
              stream.close();
              await stream.closed;
            }
            if (sim) {
              const frames = sim.frames.filter((f) => f.sub.startsWith("service."));
              expect(frames.filter((f) => f.sub === "service.close")).toHaveLength(2);
              for (const f of frames) expect(f.frame.incarnation).toBe("one");
            }
            if (sim && !paired) {
              const network = async (value: number) =>
                db()
                  .updateTable("device_instances")
                  .set({
                    instance_limits: sql<string>`jsonb_set(instance_limits,'{networkGeneration}',to_jsonb(${value}::integer))`,
                  })
                  .where("org_id", "=", orgId)
                  .where("device_id", "=", deviceId)
                  .executeTakeFirstOrThrow();
              const rotate = async (value: string) =>
                db()
                  .updateTable("device_provider_allocations")
                  .set({ docker_incarnation: value })
                  .where("org_id", "=", orgId)
                  .where("device_id", "=", deviceId)
                  .where("engine_resource_id", "=", handle.id)
                  .executeTakeFirstOrThrow();
              for (const change of ["grant", "revision", "network", "pin"]) {
                const relay = (await dispatch(0, {
                  method: "openStream",
                  args: { h, target: { service } },
                })) as DeviceStream;
                const before = sim.frames.length;
                try {
                  if (change === "grant") withdraw();
                  if (change === "revision") revision++;
                  if (change === "network") await network(2);
                  if (change === "pin") await rotate("alien");
                  await expect(relay.send(bytes), change).rejects.toThrow();
                  expect(await relay.closed, change).toMatchObject({ reason: "unconfirmed" });
                  expect(
                    sim.frames.slice(before).filter((f) => f.sub === "service.send"),
                    change,
                  ).toHaveLength(0);
                } finally {
                  relay.close();
                  await relay.closed;
                  if (change === "network") await network(1);
                  if (change === "pin") await rotate("one");
                }
              }
            }
            const tags = await db()
              .selectFrom("device_docker_service_tags")
              .selectAll()
              .where("org_id", "=", orgId)
              .where("device_id", "=", deviceId)
              .execute();
            expect(tags).toHaveLength(2);
            expect(tags[0]?.binding_id).toBe(tags[1]?.binding_id);
            if (paired) {
              await dispatch(0, { method: "suspend", args: { h } });
              expect(await dispatch(1, { method: "resume", args: { h, rules } })).toBe("resumed");
              expect(
                await dispatch(1, { method: "serviceStatus", args: serviceArgs }),
              ).toMatchObject({ state: "running" });
            }
            // Resume can unpause the Engine before persistence fails. The caller
            // never commits running, but revocation must still stop both launches.
            if (sim && paired) {
              await dispatch(0, { method: "suspend", args: { h } });
              await update().set({ status: "suspended" }).execute();
              failPin = true;
              try {
                await expect(dispatch(1, { method: "resume", args: { h, rules } })).rejects.toThrow(
                  "pin unavailable",
                );
              } finally {
                failPin = false;
              }
              expect([...sim.containers.values()].find((c) => c.id === handle.id)?.status).toBe(
                "running",
              );
              await expect(
                dispatch(1, { method: "serviceStatus", args: serviceArgs }),
              ).rejects.toThrow();
            }
            {
              const bindingId = tags[0]?.binding_id;
              if (!bindingId) throw Error("Missing Docker service binding");
              const binding = await db()
                .selectFrom("device_work_bindings")
                .selectAll()
                .where("org_id", "=", orgId)
                .where("id", "=", bindingId)
                .executeTakeFirstOrThrow();
              await kernel(0)
                .app.get(TransactionHost)
                .run(async () => {
                  await stopBinding(db(), { add: vi.fn() }, binding, "revoked");
                });
              const debt = () =>
                db()
                  .selectFrom("device_provider_stop_evidence")
                  .select("settled_at")
                  .where("org_id", "=", orgId)
                  .where("source_id", "=", bindingId)
                  .executeTakeFirstOrThrow();
              expect((await debt()).settled_at).toBeNull();
              const run = (index: number) =>
                kernel(index).app.get(GrantWorker).process({
                  kind: "stop",
                  orgId,
                  deviceId,
                  id: bindingId,
                  revision: binding.revision,
                });
              const kills = () =>
                sim?.frames
                  .filter((f) => f.sub === "kill")
                  .flatMap((f) => f.frame.tags as string[]);
              if (sim) {
                const container = [...sim.containers.values()].find((c) => c.id === handle.id);
                if (!container) throw Error("Missing Docker service container");
                const labels = container.body.Labels as Record<string, string>;
                const host = container.body.HostConfig as Record<string, unknown>;
                for (const [target, key, invalid] of [
                  [container, "id", "dc".repeat(32)],
                  [container, "id", ""],
                  [container, "status", "paused"],
                  [labels, "binding", randomUUID()],
                  [labels, "binding", undefined],
                  [host, "Memory", 1234],
                  [host, "Memory", undefined],
                ] as const) {
                  const original = Reflect.get(target, key);
                  Reflect.set(target, key, invalid);
                  try {
                    await expect(run(0)).rejects.toThrow();
                    expect((await debt()).settled_at).toBeNull();
                    expect(kills()).toEqual([]);
                  } finally {
                    Reflect.set(target, key, original);
                  }
                }
                const enrolled = await pairing(0).read();
                if (!enrolled) throw Error("Missing pairing");
                for (const invalid of [
                  { engine_id: randomUUID() },
                  { deployment_id: randomUUID() },
                ]) {
                  const read = vi
                    .spyOn(pairing(0), "read")
                    .mockResolvedValue({ ...enrolled, ...invalid });
                  try {
                    await expect(run(0)).rejects.toThrow();
                    expect((await debt()).settled_at).toBeNull();
                    expect(kills()).toEqual([]);
                  } finally {
                    read.mockRestore();
                  }
                }
              }
              if (sim && !paired) {
                // Pause a real ensure under its writer lease, just before admission.
                // The other kernel must neither deliver nor settle in that window.
                const owner = kernel(1).app.get(DockerAllocations);
                using admission = vi
                  .spyOn(owner, "admitService")
                  .mockImplementationOnce(async () => {
                    await expect(run(0)).rejects.toThrow();
                    expect((await debt()).settled_at).toBeNull();
                    expect(kills()).toEqual([]);
                    throw Error("end simulated overlap");
                  });
                await expect(
                  dispatch(1, {
                    method: "ensureService",
                    args: {
                      h,
                      spec: {
                        name: service,
                        entry: "main.js",
                        args: [],
                        runtime: "node",
                        files: { "main.js": Buffer.from(source) },
                      },
                      rules,
                    },
                  }),
                ).rejects.toThrow("end simulated overlap");
                expect(admission).toHaveBeenCalledOnce();
                const { ProviderEmergencyStop } = await import(
                  "../../src/sandbox/provider-emergency-stop.js"
                );
                const stopping = await db()
                  .selectFrom("device_work_bindings")
                  .selectAll()
                  .where("org_id", "=", orgId)
                  .where("id", "=", bindingId)
                  .executeTakeFirstOrThrow();
                await expect(
                  kernel(0)
                    .app.get(ProviderEmergencyStop)
                    .dockerTree(stopping, async () => {
                      throw Error("lost receipt");
                    }),
                ).rejects.toThrow("lost receipt");
                expect((await debt()).settled_at).toBeNull();
                expect(kills()?.sort()).toEqual(tags.map((t) => t.tag).sort());
                expect(
                  await db()
                    .selectFrom("audit_events")
                    .select("action")
                    .where("org_id", "=", orgId)
                    .where("target", "=", bindingId)
                    .where("action", "=", "device.docker_service_stop")
                    .execute(),
                ).toEqual([]);
              }
              const prior = sim?.frames.length ?? 0;
              const deliveries = await Promise.allSettled([run(0), run(1)]);
              if (deliveries[0].status === "rejected" && deliveries[1].status === "rejected")
                throw deliveries[0].reason;
              expect((await debt()).settled_at).toBeInstanceOf(Date);
              await run(1);
              if (sim) {
                expect(kills()?.slice(-2).sort()).toEqual(tags.map((t) => t.tag).sort());
                expect(sim.frames.slice(prior).filter((f) => f.sub === "kill")).toHaveLength(1);
              }
              if (sim && paired) {
                expect(kills()).toHaveLength(2);
                expect(
                  await db()
                    .selectFrom("device_instances")
                    .select("status")
                    .where("org_id", "=", orgId)
                    .where("device_id", "=", deviceId)
                    .executeTakeFirstOrThrow(),
                ).toEqual({ status: "suspended" });
                await update().set({ status: "running" }).execute();
              }
              expect(
                await dispatch(1, { method: "serviceStatus", args: serviceArgs }),
              ).toMatchObject({ state: "stopped" });
              expect(
                await db()
                  .selectFrom("audit_events")
                  .selectAll()
                  .where("org_id", "=", orgId)
                  .where("action", "=", "device.docker_service_stop")
                  .where("target", "=", bindingId)
                  .execute(),
              ).toHaveLength(2);
              await db()
                .updateTable("device_work_bindings")
                .set({ stopped_at: sql<Date>`now()-interval '11 minutes'` })
                .where("org_id", "=", orgId)
                .where("id", "=", bindingId)
                .execute();
              await kernel(0).app.get(GrantRepair).repair(orgId);
              expect(
                await db()
                  .selectFrom("device_work_bindings")
                  .select("id")
                  .where("org_id", "=", orgId)
                  .where("id", "=", bindingId)
                  .execute(),
              ).toEqual([]);
              expect(
                await db()
                  .selectFrom("device_docker_service_tags")
                  .select("tag")
                  .where("org_id", "=", orgId)
                  .where("binding_id", "=", bindingId)
                  .execute(),
              ).toHaveLength(2);
            }
            const req = {
              actor: { accountId, conversationId },
              command: "echo ok",
              timeoutMs: 5000,
              maxOutputBytes: 4096,
              rules,
              tag: tag(),
            };
            expect(await dispatch(0, { method: "exec", args: { h, req } })).toMatchObject({
              exitCode: 0,
              stdout: "ok\n",
            });
            await dispatch(1, { method: "writeFile", args: { h, path, bytes, rules } });
            const read = (await dispatch(0, {
              method: "readFile",
              args: { h, path, maxBytes: 100, rules },
            })) as { data: Uint8Array };
            expect(Buffer.from(read.data)).toEqual(bytes);
            const bg = {
              ...req,
              tag: tag(),
              background: {
                outputPath: "/workspace/.out/task.log",
                taskId: "bt_abcdef",
                retainUntilMs: Date.now() + 3600000,
              },
            };
            await dispatch(1, { method: "startBackground", args: { h, req: bg } });
            await expect
              .poll(() => dispatch(0, { method: "backgroundStatus", args: { h, tag: bg.tag } }), {
                timeout: 15000,
              })
              .toMatchObject({ state: "exited", exitCode: 0 });
            expect(
              await dispatch(1, {
                method: "backgroundTail",
                args: { h, tag: bg.tag, fromByte: 0, maxBytes: 4096 },
              }),
            ).toMatchObject({ stdout: "ok\n" });
            expect(
              await dispatch(0, { method: "list", args: { h, path: "/workspace", limit: 100 } }),
            ).toMatchObject({
              entries: expect.arrayContaining([{ name: "AGENTS.md", isDir: false }]),
            });
            expect(
              await dispatch(1, { method: "scan", args: { h, base: "/workspace" } }),
            ).toContainEqual(expect.objectContaining({ path: "/workspace" }));
            if (!paired) {
              await dispatch(0, { method: "suspend", args: { h } });
              expect(await dispatch(1, { method: "resume", args: { h, rules } })).toBe("resumed");
            }
            if (sim) {
              const settled = sim.frames.filter((f) => f.sub === "settle");
              // Both paired resumes, including the failed pin, must keep both launches.
              expect(settled).toHaveLength(paired ? 3 : 2);
              for (const resumed of settled.slice(1)) {
                expect((resumed.frame.live as string[]).sort()).toEqual(
                  paired ? tags.map((t) => t.tag).sort() : [],
                );
              }
            }
            const guard = guards.get(paired ? "paired" : "local");
            if (!guard) throw Error("No guard");
            for (const reason of ["abort", "revoke"] as const) {
              // T2 / T6. A tree which survives cancellation would create a marker.
              const marker = `/workspace/${reason}`;
              const owed = tag();
              interruptedAt = 0;
              await expect(
                dispatch(
                  0,
                  {
                    method: "exec",
                    args: {
                      h,
                      req: {
                        ...req,
                        tag: owed,
                        command: `(sleep 4 && touch ${marker}) & wait`,
                        timeoutMs: 20000,
                      },
                    },
                  },
                  reason,
                ),
              ).rejects.toThrow();
              expect(interruptedAt).toBeGreaterThan(0);
              await guard.waitForConnections(0);
              expect(performance.now() - interruptedAt).toBeLessThan(5000);
              const stopped = await dispatch(1, { method: "kill", args: { h, tags: [owed] } });
              expect(stopped).toMatchObject({ stopped: [owed] });
              expect(
                await dispatch(1, { method: "exec", args: { h, req: { ...req, tag: tag() } } }),
              ).toMatchObject({ exitCode: 0 });
            }
            if (live) {
              // T12. Read one background log through a succession of independent leases.
              const long = {
                ...bg,
                tag: tag(),
                command: "printf '%065536d' 0",
                maxOutputBytes: 131072,
                background: {
                  ...bg.background,
                  taskId: "bt_bcdefg",
                  outputPath: "/workspace/.out/long.log",
                },
              };
              await dispatch(1, { method: "startBackground", args: { h, req: long } });
              await expect
                .poll(
                  () => dispatch(0, { method: "backgroundStatus", args: { h, tag: long.tag } }),
                  { timeout: 20000 },
                )
                .toMatchObject({ state: "exited", exitCode: 0 });
              let text = "";
              while (text.length < 65536) {
                const window = (await dispatch(0, {
                  method: "backgroundTail",
                  args: { h, tag: long.tag, fromByte: text.length, maxBytes: 4096 },
                })) as { nextByte: number; stdout: string };
                expect(window.nextByte).toBeGreaterThan(text.length);
                text += window.stdout;
                expect(window.nextByte).toBe(text.length);
                await guard.waitForConnections(0);
              }
              expect(text).toBe("0".repeat(65536));
              // T7. Stop the initiating kernel after acceptance. Only the supervisor may
              // time the command out, and a different kernel must be able to settle it.
              const orphan = {
                ...bg,
                tag: tag(),
                command: "sleep 30",
                timeoutMs: 7500,
                background: {
                  ...bg.background,
                  taskId: "bt_cdefgh",
                  outputPath: "/workspace/.out/orphan.log",
                },
              };
              await dispatch(1, { method: "startBackground", args: { h, req: orphan } });
              await expect(
                dispatch(0, { method: "backgroundStatus", args: { h, tag: orphan.tag } }),
              ).resolves.toMatchObject({ state: "running" });
              await kernel(1).close();
              try {
                await expect
                  .poll(
                    () => dispatch(0, { method: "backgroundStatus", args: { h, tag: orphan.tag } }),
                    { timeout: 20000 },
                  )
                  .toMatchObject({ state: "exited", timedOut: true });
                await dispatch(0, { method: "suspend", args: { h } });
                expect(await dispatch(0, { method: "resume", args: { h, rules } })).toBe("resumed");
                for (const reason of ["abort", "revoke"]) {
                  expect(
                    await dispatch(0, {
                      method: "stat",
                      args: { h, path: `/workspace/${reason}`, rules },
                    }),
                  ).toBeNull();
                }
              } finally {
                kernels[1] = await live.startReplica();
              }
            }
            if (!paired) {
              const pin = async () =>
                (
                  await db()
                    .selectFrom("device_provider_allocations")
                    .select("docker_incarnation")
                    .where("org_id", "=", orgId)
                    .where("device_id", "=", deviceId)
                    .where("engine_resource_id", "=", handle.id)
                    .executeTakeFirstOrThrow()
                ).docker_incarnation;
              const first = await pin();
              if (sim) sim.incarnation = "successor";
              else await restartTierInstance(handle.id);
              failPin = true;
              try {
                await expect(dispatch(0, { method: "resume", args: { h, rules } })).rejects.toThrow(
                  "pin unavailable",
                );
              } finally {
                failPin = false;
              }
              expect(await pin()).toBe(first);
              await expect(
                dispatch(1, { method: "serviceStatus", args: serviceArgs }),
              ).rejects.toMatchObject({
                subcommand: "service.status",
                code: "invalid_frame",
                message: expect.stringContaining("incarnation"),
              });
              expect(await pin()).toBe(first);
              expect(await dispatch(1, { method: "resume", args: { h, rules } })).toBe("resumed");
              const next = await pin();
              expect(next).not.toBe(first);
              if (sim) expect(next).toBe("successor");
              if (!delayedPin || !first) throw Error("Missing initial verification");
              await expect(delayedPin(first)).rejects.toThrow();
              expect(await pin()).toBe(next);
              expect(await dispatch(0, { method: "resume", args: { h, rules } })).toBe("resumed");
              expect(await pin()).toBe(next);
              expect(
                await dispatch(1, { method: "serviceStatus", args: serviceArgs }),
              ).toMatchObject({ state: "stopped" });
            }
            if (!paired) {
              // T1b. Preserve the allocation, revision and handles across the switch.
              const before = await pairing(0).read();
              paired = true;
              adapter = runtime === "runc";
              if (adapter) installRuncAdapter();
              target("paired");
              expect(
                await dispatch(1, { method: "exec", args: { h, req: { ...req, tag: tag() } } }),
              ).toMatchObject({ exitCode: 0 });
              expect(await pairing(0).read()).toMatchObject({
                mode: "paired",
                engine_id: before?.engine_id,
              });
              expect(
                (await audit()).filter((e) => e.action === "device_engine.mode_raised"),
              ).toHaveLength(1);
            }
            if (sim) {
              const name = "demo.orphan";
              await dispatch(1, {
                method: "ensureService",
                args: {
                  h,
                  spec: {
                    name,
                    entry: "main.js",
                    args: [],
                    runtime: "node",
                    files: { "main.js": Buffer.from(source) },
                  },
                  rules,
                },
              });
              const orphan = await db()
                .selectFrom("device_work_bindings")
                .selectAll()
                .where("org_id", "=", orgId)
                .where("device_id", "=", deviceId)
                .where("service", "=", name)
                .executeTakeFirstOrThrow();
              await kernel(0)
                .app.get(TransactionHost)
                .run(async () => {
                  await stopBinding(db(), { add: vi.fn() }, orphan, "revoked");
                });
              afterDestroy = async () => {
                const count = sim?.frames.length;
                await kernel(1).app.get(GrantWorker).process({
                  kind: "stop",
                  orgId,
                  deviceId,
                  id: orphan.id,
                  revision: orphan.revision,
                });
                expect(sim?.frames.length).toBe(count);
                expect(
                  await db()
                    .selectFrom("device_provider_stop_evidence")
                    .select("settled_at")
                    .where("org_id", "=", orgId)
                    .where("source_id", "=", orphan.id)
                    .executeTakeFirstOrThrow(),
                ).toMatchObject({ settled_at: expect.any(Date) });
                expect(
                  await db()
                    .selectFrom("audit_events")
                    .select("action")
                    .where("org_id", "=", orgId)
                    .where("target", "=", orphan.id)
                    .where("action", "=", "device.docker_service_stop")
                    .execute(),
                ).toEqual([]);
              };
            }
          } finally {
            await dispatch(0, { method: "destroy", args: { h, fence } });
            await dispatch(1, { method: "destroyFileSystem", args: { fileSystem } });
          }
          await afterDestroy?.();
          if (sim) {
            expect(sim.containers.size).toBe(0);
            expect(sim.volumes.size).toBe(0);
          }
        });
      } finally {
        await rawDb.destroy();
      }
    });
  }
}

it("T10 the isolated Docker child cannot connect to sandbox-proxy by name or address", async ({
  skip,
}) => {
  if (!live) return skip("not run: needs the dedicated CI isolation Engine");
  const child = point(0);
  const deviceId = new URL(origin).hostname;
  const { orgId } = live;
  const bound = {
    orgId,
    deviceId,
    instanceId: deviceId,
    generation: child.revision,
    provider: "device-docker",
    revision: child.revision,
    point: DEVICE_PROVIDER_EXTENSION_POINT,
    method: "report",
    principal: { kind: "worker" },
    signal,
    holder: "c7",
    check: async () => {},
    dispose: () => {},
    parentDeadline: performance.now() + 60000,
  } as const;
  await expect(
    withOrgScope(orgId, () =>
      invokeIsolatedDevice(child.impl, bound, {
        method: "report",
        args: { device: { orgId, deviceId, handle: null } },
      }),
    ),
  ).resolves.toMatchObject({ description: { en: "unreachable" } });
});
