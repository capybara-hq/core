import { randomUUID } from "node:crypto";
import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  isDeviceRequestNotSent,
  isSandboxOperationOutcomeUnknownError,
  SandboxGoneError,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type KernelConfig, KernelConfigSchema } from "../../src/config/schema.js";
import { startEnginePeerProbe } from "../../src/extensions/isolated/engine-peer-probe.js";
import * as identityAudit from "../../src/identity/audit.js";
import { openDeviceEngineCli } from "../../src/infra/cli/device-engine.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { currentStore, TransactionHost } from "../../src/infra/database/transaction-host.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { startDeviceEngineGuard } from "../../src/sandbox/device-engine-guard/guard.js";
import type { AttestAnswer } from "../../src/sandbox/device-engine-pairing/attest-answer.js";
import { DeviceEnginePairings } from "../../src/sandbox/device-engine-pairing/pairings.js";
import {
  DEVICE_ENGINE_TEST_SOURCE,
  DeviceEngineRoutes,
  type EnginePlacement,
} from "../../src/sandbox/device-engine-pairing/routes.js";
import { NetworkRepublishRequiredError } from "../../src/sandbox/network-republish.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import type { StopTarget } from "../../src/sandbox/provider-transports/contracts.js";
import {
  type DockerProfile,
  type DockerWork,
  dockerContainerBody,
  dockerTransport,
  retireDockerInstance,
} from "../../src/sandbox/provider-transports/docker.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";
import {
  agentFrame,
  completeFrame,
  DEVICE_ID,
  EGRESS_IMAGE,
  type FakeEngine,
  jsonReply,
  multiplexed,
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
const DEPLOYMENT = "7e57e57e-aaaa-4bbb-8ccc-dddddddddddd";
const OTHER_DEPLOYMENT = "7e57e57e-aaaa-4bbb-8ccc-eeeeeeeeeeee";
const IMAGES = { sandbox: SANDBOX_IMAGE, egress: EGRESS_IMAGE };
const OWNER = { engineGid: process.getgid?.() ?? 0, engineOwnerUid: process.getuid?.() ?? 0 };
const CONTAINER = "cap-device-d7-g1";
/** One of the route's own device's instances: the route binds create names to them (C4b). */
const OWN_CONTAINER = `cap-device-${DEVICE_ID}-g1`;

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let d: FakeEngine;
let i: FakeEngine;
let relay: Awaited<ReturnType<typeof startProxyRelay>>;
/**
 * The kernel test seam: whether the route accepts a guard that runs with the test-only source
 * opt-out. Manual enrollment uses separate guards requiring a proxy-supplied source.
 */
const testSource = { accepted: true };
let config: KernelConfig;
const guards: Record<
  "paired" | "deviceOnly" | "sameDaemon" | "otherDeployment" | "manual" | "shared" | "sharedWork",
  string
> = {
  paired: "",
  deviceOnly: "",
  sameDaemon: "",
  otherDeployment: "",
  manual: "",
  shared: "",
  sharedWork: "",
};
const teardown: (() => Promise<unknown>)[] = [];

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const tmp = await shortTmp();
  teardown.push(tmp.remove);
  d = await startFakeEngine(tmp.dir, "d", ID_D);
  i = await startFakeEngine(tmp.dir, "i", ID_I);
  teardown.push(d.close, i.close);
  const keyPath = `${tmp.dir}/k`;
  const guard = async (
    name: string,
    extra: { probeSocket?: string; deploymentId?: string; requireSource?: boolean },
  ) => {
    const g = await startDeviceEngineGuard({
      ...OWNER,
      listen: `${tmp.dir}/${name}`,
      engineSocket: d.path,
      keyPath,
      deploymentId: extra.deploymentId ?? DEPLOYMENT,
      callerSecret: TEST_CALLER_SECRET,
      images: IMAGES,
      ...(extra.probeSocket && { probeSocket: extra.probeSocket }),
      deadlines: { attestMs: 3_000, probeMs: 1_000 },
      // Each guard sees a single source throughout this file. The
      // default burst of 64 would refuse attest_rate partway through the file.
      limits: { attestBurst: 1_000_000 },
      allowMissingSourceForTests: !extra.requireSource,
    });
    teardown.push(g.close);
    return `${tmp.dir}/${name}`;
  };
  guards.deviceOnly = await guard("g0", {});
  for (const [probe, engine] of [
    ["p1", i],
    ["p2", d],
    ["p3", d],
  ] as const) {
    const p = await startEnginePeerProbe({
      ...OWNER,
      listen: `${tmp.dir}/${probe}`,
      runtime: probe === "p3" ? "runsc" : "userns",
      engineSocket: engine.path,
      keyPath,
    });
    teardown.push(p.close);
  }
  guards.paired = await guard("g1", { probeSocket: `${tmp.dir}/p1` });
  guards.sameDaemon = await guard("g2", { probeSocket: `${tmp.dir}/p2` });
  guards.otherDeployment = await guard("g3", { deploymentId: OTHER_DEPLOYMENT });
  guards.manual = await guard("g4", { requireSource: true });
  guards.shared = await guard("g5", { requireSource: true, probeSocket: `${tmp.dir}/p3` });
  guards.sharedWork = await guard("g6", { probeSocket: `${tmp.dir}/p3` });
  relay = await startProxyRelay(guards.paired);
  teardown.push(relay.close);
  config = KernelConfigSchema.parse({
    db: { url: pgc.url, poolMax: 5 },
    redis: { url: rd.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
    marketplaces: { official: { enabled: false } },
    http: { port: 0 },
    deployment: { id: DEPLOYMENT },
    sandbox: {
      engineGuard: { callerSecret: TEST_CALLER_SECRET },
      dockerEngine: { url: relay.url },
    },
  });
  k = await startKernel(config, {
    overrides: [{ provide: DEVICE_ENGINE_TEST_SOURCE, useValue: () => testSource.accepted }],
  });
});

afterAll(async () => {
  await k?.close();
  for (const step of teardown.reverse()) await step();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const db = () => k.app.get(KernelDb).db;
const routes = () => k.app.get(DeviceEngineRoutes);
const pairings = () => k.app.get(DeviceEnginePairings);

beforeEach(async () => {
  testSource.accepted = true;
  relay.target(guards.paired);
  d.requests.length = 0;
  d.reply = undefined;
  d.tunnel = undefined;
  d.info = defaultInfoD();
  d.images = new Set([SANDBOX_IMAGE, EGRESS_IMAGE]);
  relay.intercept = undefined;
  await asPlatform("test reset", async () => {
    await db().deleteFrom("device_engine_pairings").execute();
    await db().deleteFrom("audit_events").where("action", "like", "device_engine.%").execute();
    await db().deleteFrom("devices").where("provider", "=", "device-docker").execute();
  });
});
afterEach(() => vi.restoreAllMocks());

function sharedWithoutArmor() {
  return {
    ...defaultInfoD(),
    OSType: "linux",
    CpuCfsQuota: true,
    CpuCfsPeriod: true,
    MemoryLimit: true,
    SwapLimit: true,
    PidsLimit: true,
    SecurityOptions: ["name=seccomp,profile=builtin"],
  };
}

function defaultInfoD(): Record<string, unknown> {
  return {
    ID: ID_D,
    ServerVersion: "29.1.2",
    SecurityOptions: ["name=apparmor", "name=seccomp,profile=builtin", "name=cgroupns"],
    CgroupVersion: "2",
    Runtimes: {
      runc: { path: "runc" },
      runsc: { path: "/usr/local/bin/runsc", runtimeArgs: ["--oci-seccomp"] },
    },
  };
}

const isolated: EnginePlacement = { kind: "isolated" };
function inProcess(granted: { value: boolean }, runtime: "runsc" | "runc" = "runsc") {
  return {
    kind: "device-only",
    runtime,
    noIsolationGranted: async () => granted.value,
  } satisfies EnginePlacement;
}

function open(placement: EnginePlacement, signal = new AbortController().signal) {
  return routes().open({
    placement,
    images: IMAGES,
    deviceId: DEVICE_ID,
    egressNetwork: "cap-sandbox",
    bind: async () => true,
    secret: () => "registry",
    signal,
  });
}

async function row() {
  return db().selectFrom("device_engine_pairings").selectAll().executeTakeFirst();
}
async function audits() {
  return asPlatform("test reads the platform audit", () =>
    db()
      .selectFrom("audit_events")
      .select(["action", "actor_account_id", "org_id", "detail"])
      .where("action", "like", "device_engine.%")
      .orderBy("id")
      .execute(),
  );
}

/** Writes a record directly (a deployment that enrolled earlier). */
async function seedRow(values: {
  tag?: string;
  mode?: "paired" | "device-only";
  deployment?: string;
}) {
  const answer = await routes().measure(new AbortController().signal);
  await db()
    .insertInto("device_engine_pairings")
    .values({
      deployment_id: values.deployment ?? DEPLOYMENT,
      engine_id: randomUUID(),
      engine_tag: values.tag ?? answer.engineTag,
      mode: values.mode ?? "paired",
      generation: 1,
      enrolled_by: "system",
    })
    .execute();
  const seeded = await row();
  if (!seeded) throw new Error("the record was not written");
  return seeded;
}

async function seedDockerDevice(opts: { deleted?: boolean } = {}) {
  const accountId = randomUUID();
  const orgId = randomUUID();
  await db()
    .insertInto("accounts")
    .values({ id: accountId, display_name: "Owner", email: null })
    .execute();
  await asPlatform("test seeds an org", () =>
    db()
      .insertInto("orgs")
      .values({ id: orgId, slug: orgId, name: "Org", created_by: accountId })
      .execute(),
  );
  await withOrgScope(orgId, () =>
    db()
      .insertInto("devices")
      .values({
        id: randomUUID(),
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: accountId,
        provider: "device-docker",
        name: "Docker",
        ...(opts.deleted && { deleted_at: new Date() }),
      })
      .execute(),
  );
}

const wire = (method: string, path: string, query: Record<string, string> = {}, body?: object) =>
  JSON.stringify({
    origin: relay.url,
    method,
    path,
    query,
    headers: body ? { "Content-Type": "application/json" } : {},
    ...(body && { body }),
  });

async function expectRefused(promise: Promise<unknown>, reason: string) {
  const error = (await promise.then(
    () => undefined,
    (e: unknown) => e,
  )) as { code?: string; details?: { reason: string }[] } | undefined;
  expect(error?.code).toBe("device.unavailable");
  expect(error?.details).toEqual([{ reason }]);
}

const AGENT_DIGEST = "d".repeat(64);
const allocation = (n: number) => `01941f29-7c00-4000-8000-00000000000${n}`;

/** Profile v2 of one instance on the fake Engine `d`, for the production route `opened`. */
function dockerProfile(opened: Awaited<ReturnType<typeof open>>, resourceId = ""): DockerProfile {
  return {
    identity: {
      orgId: "org",
      deviceId: DEVICE_ID,
      generation: allocation(1),
      provider: "device-docker",
      deploymentId: opened.route.deploymentId,
      engineId: opened.route.engineId,
      resourceId,
      allocationId: allocation(4),
      role: "instance",
      fence: "9",
    },
    fileSystem: { allocationId: allocation(2) },
    image: SANDBOX_IMAGE,
    egressImage: EGRESS_IMAGE,
    agentDigest: AGENT_DIGEST,
    runtime: opened.runtime,
    memory: 536870912,
    nanoCpus: 1_000_000_000,
    diskMb: 1024,
    egress: { network: "cap-sandbox", deniedCidrs: ["10.0.0.0/8"], refuseOpenNetwork: false },
  };
}
/** The rules the integration calls carry unless they change them, and their network fence. */
const SIM_ALLOWED = { allowlist: ["example.com"] };
const SIM_NET = { publicNetwork: SIM_ALLOWED, networkFence: "9" };
const SIM_FS = `cap-device-${DEVICE_ID}`;
const SIM_CONTAINER = `${SIM_FS}-g${allocation(1)}`;

/** One transport call over the production route; the work's call is bound as C5 will bind it. */
function transportCall(
  opened: Awaited<ReturnType<typeof open>>,
  profile: DockerProfile,
  work: DockerWork,
  check: () => Promise<void> = async () => {},
  exclusive = work.method === "create" || work.method === "resume",
) {
  const fs = ["createFileSystem", "destroyFileSystem", "destroyFileSystemByName"].includes(
    work.method,
  );
  const call: BoundDeviceCall<DockerWork["method"]> = {
    ...profile.identity,
    instanceId: fs
      ? SIM_FS
      : work.method === "create" || work.method === "destroyByName"
        ? SIM_CONTAINER
        : profile.identity.resourceId,
    generation: fs ? profile.fileSystem.allocationId : profile.identity.allocationId,
    revision: "rev",
    holder: "holder",
    principal: { kind: "worker" },
    method: work.method,
    signal: new AbortController().signal,
    parentDeadline: performance.now() + 30_000,
    point: DEVICE_PROVIDER_EXTENSION_POINT,
    check,
    dispose: () => {},
    ...(exclusive && { exclusive: true as const }),
  };
  const creation = work.method === "create" || work.method === "createFileSystem";
  const transport = dockerTransport(opened.route, profile, call, work, "opaque");
  return withOrgScope("org", () =>
    transport.dispatch(call, { step: work.method, localIds: creation ? [] : ["opaque"] }),
  );
}

/** A suspend of a running instance through dockerTransport over the production route. */
function suspendCall(
  opened: Awaited<ReturnType<typeof open>>,
  check: () => Promise<void> = async () => {},
) {
  const sim = startDockerSim(d, AGENT_DIGEST);
  const id = "e".repeat(64);
  const profile = dockerProfile(opened, id);
  sim.containers.set(SIM_CONTAINER, {
    id,
    name: SIM_CONTAINER,
    body: dockerContainerBody(profile),
    status: "running",
  });
  return transportCall(opened, profile, { method: "suspend" }, check);
}

describe("the route's policy and identity checks", () => {
  it("dials nothing on a policy refusal: device-only without a live host.no-isolation grant", async () => {
    const before = relay.dials;
    await expectRefused(open(inProcess({ value: false })), "placement_refused");
    expect(relay.dials).toBe(before);
    expect(await row()).toBeUndefined();
  });

  it("dials nothing for a route whose device is not a UUID", async () => {
    await seedRow({});
    const before = relay.dials;
    for (const deviceId of ["d7", "", `${DEVICE_ID}-g1`]) {
      await expectRefused(
        routes().open({
          placement: isolated,
          images: IMAGES,
          deviceId,
          egressNetwork: "cap-sandbox",
          bind: async () => true,
          secret: () => "registry",
          signal: new AbortController().signal,
        }),
        "request_refused",
      );
    }
    expect(relay.dials).toBe(before);
  });

  it("dials nothing for a route whose egress network is a device's or not the kernel's (C4b)", async () => {
    await seedRow({});
    const before = relay.dials;
    for (const egressNetwork of [`cap-device-${DEVICE_ID}-net`, "bridge", "cap-", ""]) {
      await expectRefused(
        routes().open({
          placement: isolated,
          images: IMAGES,
          deviceId: DEVICE_ID,
          egressNetwork,
          bind: async () => true,
          secret: () => "registry",
          signal: new AbortController().signal,
        }),
        "request_refused",
      );
    }
    expect(relay.dials).toBe(before);
  });

  it("sends zero business bytes on a changed tag", async () => {
    await seedRow({ tag: "f".repeat(64) });
    const opened = await open(isolated);
    await expectRefused(suspendCall(opened), "tag_mismatch");
    expect(d.business()).toEqual([]);
  });

  it("sends zero business bytes when the peer is the same daemon (equal tags)", async () => {
    await seedRow({});
    relay.target(guards.sameDaemon);
    const opened = await open(isolated);
    await expectRefused(suspendCall(opened), "attest_refused");
    expect(d.business()).toEqual([]);
  });

  it("sends zero business bytes with no record while a Docker device exists (no tag to compare)", async () => {
    await seedDockerDevice();
    await expectRefused(open(isolated), "not_enrolled");
    expect(d.business()).toEqual([]);
    expect(await row()).toBeUndefined();
  });

  it("sends zero business bytes on a deployment ID mismatch, with the guard or the record", async () => {
    await seedRow({ mode: "device-only" });
    relay.target(guards.otherDeployment);
    await expectRefused(suspendCall(await open(inProcess({ value: true }))), "deployment_mismatch");
    await db().deleteFrom("device_engine_pairings").execute();
    relay.target(guards.paired);
    await seedRow({ deployment: OTHER_DEPLOYMENT });
    await expectRefused(suspendCall(await open(isolated)), "deployment_mismatch");
    expect(d.business()).toEqual([]);
  });

  it("sends zero business bytes on a mode mismatch: a device-only attest against a paired record", async () => {
    const paired = await seedRow({ mode: "paired" });
    relay.target(guards.deviceOnly);
    await expectRefused(suspendCall(await open(inProcess({ value: true }))), "mode_mismatch");
    expect(d.business()).toEqual([]);
    expect(await row()).toEqual(paired);
  });

  it("sends zero business bytes to a guard running with the test-only source opt-out, outside test config", async () => {
    const seeded = await seedRow({});
    testSource.accepted = false;
    const opened = await open(isolated);
    await expectRefused(suspendCall(opened), "test_source_flag");
    expect(d.business()).toEqual([]);
    // Nothing about the record changed: the refusal is the guard's configuration, not the Engine.
    expect(await row()).toEqual(seeded);
  });

  it("refuses the automatic first enrollment through such a guard, outside test config", async () => {
    testSource.accepted = false;
    await expectRefused(open(isolated), "test_source_flag");
    expect(await row()).toBeUndefined();
    expect(await audits()).toEqual([]);
  });

  it("works end to end and hands the transport the record's engine_id", async () => {
    const seeded = await seedRow({});
    const opened = await open(isolated);
    expect(opened.route.engineId).toBe(seeded.engine_id);
    await expect(suspendCall(opened)).resolves.toEqual({ value: null });
    expect(d.business().map((r) => `${r.method} ${r.path}`)).toEqual([
      `GET /v1.44/containers/${SIM_CONTAINER}/json`,
      `POST /v1.44/containers/${SIM_CONTAINER}/pause`,
      `GET /v1.44/containers/${SIM_CONTAINER}/json`,
    ]);
    // One connection carried every attest and both requests.
    expect(new Set(d.business().map((r) => r.connection)).size).toBe(1);
  });
});

describe("the connection", () => {
  it("never redials: a lost connection refuses the next attest and is not-sent for a send", async () => {
    await seedRow({});
    const { route, isOpen } = await open(isolated);
    const signal = new AbortController().signal;
    await route.attest(signal);
    const dials = relay.dials;
    relay.cut();
    await expect.poll(isOpen).toBe(false);
    const sent = await route.send(wire("GET", `/v1.44/containers/${CONTAINER}/json`), signal).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(isDeviceRequestNotSent(sent)).toBe(true);
    await expectRefused(route.attest(signal), "connection_lost");
    expect(relay.dials).toBe(dials);
    expect(d.business()).toEqual([]);
  });

  it("is DeviceRequestNotSentError when the guard is unreachable before the first send", async () => {
    await seedRow({});
    relay.target(`${guards.paired}-missing`);
    const { route } = await open(isolated);
    const error = await route.attest(new AbortController().signal).then(
      () => undefined,
      (e: unknown) => e,
    );
    // The relay accepted, the guard did not: nothing of the request reached any Engine.
    expect(isDeviceRequestNotSent(error)).toBe(true);
    expect(d.business()).toEqual([]);
    relay.target(guards.paired);
  });

  it("refuses a send without a fresh attest on this connection", async () => {
    await seedRow({});
    const { route } = await open(isolated);
    const signal = new AbortController().signal;
    await route.attest(signal);
    await route.send(wire("GET", `/v1.44/containers/${CONTAINER}/json`), signal);
    await expectRefused(
      route.send(wire("GET", `/v1.44/containers/${CONTAINER}/json`), signal),
      "not_attested",
    );
    expect(d.business()).toHaveLength(1);
  });

  it("stops mid-call when the grant is revoked: no request after the revocation", async () => {
    await asPlatform("test", () => seedRow({ mode: "device-only" }));
    relay.target(guards.deviceOnly);
    const granted = { value: true };
    const opened = await open(inProcess(granted));
    let calls = 0;
    const revoked = suspendCall(opened, async () => {
      // The live call check after the first send's post-send attest (the third: the image
      // check, the first send's own, then this one): the revocation lands.
      if (++calls === 3) {
        granted.value = false;
        throw new Error("grant revoked");
      }
    });
    await expect(revoked).rejects.toThrow("grant revoked");
    expect(d.business().map((r) => r.path)).toEqual([`/v1.44/containers/${SIM_CONTAINER}/json`]);
    // The route itself refuses the next attest from the live grant.
    await expectRefused(opened.route.attest(new AbortController().signal), "placement_refused");
    expect(d.business()).toHaveLength(1);
  });

  it("refuses a device-only attest once host.no-isolation is gone, even on an open route", async () => {
    await seedRow({ mode: "device-only" });
    relay.target(guards.deviceOnly);
    const granted = { value: true };
    const { route } = await open(inProcess(granted));
    await route.attest(new AbortController().signal);
    granted.value = false;
    await expectRefused(route.attest(new AbortController().signal), "placement_refused");
    expect(d.business()).toEqual([]);
  });
});

/** A send whose bytes left the kernel and whose outcome it cannot know: never device.unavailable. */
async function expectOutcomeUnknown(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(isSandboxOperationOutcomeUnknownError(error)).toBe(true);
  expect((error as { reason?: string }).reason).toBe("outcome_unknown");
  expect((error as { code?: string }).code).not.toBe("device.unavailable");
  expect(isDeviceRequestNotSent(error)).toBe(false);
}

describe("after a business send", () => {
  const inspectPath = `/v1.44/containers/${CONTAINER}/json`;
  const onInspect = (action: string) => (line: string) =>
    line.startsWith(`GET ${inspectPath} `) ? action : undefined;
  async function attested() {
    await seedRow({});
    const opened = await open(isolated);
    await opened.route.attest(new AbortController().signal);
    return opened;
  }

  it("is outcome_unknown, never device.unavailable, when the connection drops after the write", async () => {
    const { route } = await attested();
    relay.intercept = onInspect("drop");
    await expectOutcomeUnknown(route.send(wire("GET", inspectPath), new AbortController().signal));
    // The request did reach the Engine: that is why its outcome is unknown.
    await d.waitForRequest(inspectPath);
  });

  it("is outcome_unknown on a proxy 502 after the write", async () => {
    const { route } = await attested();
    relay.intercept = onInspect(
      "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    );
    await expectOutcomeUnknown(route.send(wire("GET", inspectPath), new AbortController().signal));
    await d.waitForRequest(inspectPath);
  });

  it("keeps an attest refusal device.unavailable with zero business bytes", async () => {
    await seedRow({ tag: "b".repeat(64) });
    await expectRefused(suspendCall(await open(isolated)), "tag_mismatch");
    expect(d.business()).toEqual([]);
  });

  it("reports a request after a Connection: close answer as not sent", async () => {
    const { route } = await attested();
    relay.intercept = onInspect(
      "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
    );
    const signal = new AbortController().signal;
    await expect(route.send(wire("GET", inspectPath), signal)).resolves.toEqual({});
    const next = await route.send(wire("GET", inspectPath), signal).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(isDeviceRequestNotSent(next)).toBe(true);
    await d.waitForRequest(inspectPath);
  });
});

describe("required facts", () => {
  it("refuses isolated placement without runsc, before any business byte", async () => {
    await seedRow({});
    d.info = { ...defaultInfoD(), Runtimes: { runc: { path: "runc" } } };
    await expectRefused(suspendCall(await open(isolated)), "runsc_missing");
    expect(d.business()).toEqual([]);
  });

  it("refuses isolated placement when runsc does not apply the container's seccomp profile", async () => {
    await seedRow({});
    d.info = {
      ...defaultInfoD(),
      Runtimes: { runc: { path: "runc" }, runsc: { path: "/usr/local/bin/runsc" } },
    };
    await expectRefused(suspendCall(await open(isolated)), "runsc_missing");
    expect(d.business()).toEqual([]);
  });

  it("requires runsc in device-only placement unless the config opts into runc", async () => {
    await seedRow({ mode: "device-only" });
    relay.target(guards.deviceOnly);
    d.info = { ...defaultInfoD(), Runtimes: { runc: { path: "runc" } } };
    const granted = { value: true };
    await expectRefused(suspendCall(await open(inProcess(granted))), "runsc_missing");
    await expect(suspendCall(await open(inProcess(granted, "runc")))).resolves.toEqual({
      value: null,
    });
  });

  it.each([false, true])(
    "admits only a pinned pull when images are missing (shared without AppArmor %s)",
    async (shared) => {
      if (shared) {
        relay.target(guards.sharedWork);
        d.info = sharedWithoutArmor();
      }
      await seedRow({});
      d.images.delete(EGRESS_IMAGE);
      const { route } = await open(isolated);
      const signal = new AbortController().signal;
      await route.attest(signal);
      await expectRefused(
        route.send(wire("GET", `/v1.44/containers/${CONTAINER}/json`), signal),
        "images_missing",
      );
      const reopened = await open(isolated);
      await reopened.route.attest(signal);
      await expectRefused(
        reopened.route.send(
          wire("POST", "/v1.44/images/create", { fromImage: "ghcr.io/other/image:latest" }),
          signal,
        ),
        "request_refused",
      );
      const pulling = await open(isolated);
      await pulling.route.attest(signal);
      d.reply = (r) =>
        r.path.startsWith("/v1.44/images/create")
          ? jsonReply(200, `{"status":"Pulling"}\n{"status":"Downloaded"}\n`, "chunked")
          : undefined;
      await pulling.route.send(
        wire("POST", "/v1.44/images/create", { fromImage: EGRESS_IMAGE }),
        signal,
      );
      expect(d.business().map((r) => r.path)).toEqual([
        `/v1.44/images/create?fromImage=${EGRESS_IMAGE}`,
      ]);
    },
  );

  it("sends inspect, unpause, stop, kill and remove without the pinned images, for this device's containers only", async () => {
    await seedRow({});
    d.images.clear();
    const signal = new AbortController().signal;
    const own = `/v1.44/containers/${SIM_CONTAINER}`;
    const { route } = await open(isolated);
    const proxy = `/v1.44/containers/${SIM_FS}-egress`;
    const sends = [
      wire("GET", `${own}/json`),
      wire("POST", `${own}/unpause`),
      wire("POST", `${own}/stop`, { t: "5" }),
      wire("POST", `${own}/kill`),
      wire("DELETE", own, { v: "false" }),
      // a retirement's removal of the device's proxy
      wire("GET", `${proxy}/json`),
      wire("DELETE", proxy, { force: "true", v: "false" }),
    ];
    for (const text of sends) {
      await route.attest(signal);
      await route.send(text, signal);
    }
    expect(d.business().map((r) => `${r.method} ${r.path}`)).toEqual([
      `GET ${own}/json`,
      `POST ${own}/unpause`,
      `POST ${own}/stop?t=5`,
      `POST ${own}/kill`,
      `DELETE ${own}?v=false`,
      `GET ${proxy}/json`,
      `DELETE ${proxy}?force=true&v=false`,
    ]);
    const other = `cap-device-${ID_I}-g${allocation(1)}`;
    for (const path of [
      // Another device's instance, names outside the instance form, and work verbs.
      `/v1.44/containers/${other}/stop`,
      `/v1.44/containers/${CONTAINER}/stop`,
      `/v1.44/containers/${SIM_FS}-g/stop`,
      `/v1.44/containers/${SIM_CONTAINER}/pause`,
      `/v1.44/containers/${SIM_CONTAINER}/start`,
      `/v1.44/containers/${SIM_CONTAINER}/exec`,
      // the proxy: its inspect and removal only
      `/v1.44/containers/${SIM_FS}-egress/stop`,
      `/v1.44/containers/${SIM_FS}-egress/start`,
      `/v1.44/containers/cap-device-${ID_I}-egress/json`,
    ]) {
      const refused = await open(isolated);
      await refused.route.attest(signal);
      await expectRefused(refused.route.send(wire("POST", path), signal), "images_missing");
    }
    expect(d.business()).toHaveLength(sends.length);
  });

  it("admits a create only with a pinned digest and the forced runtime, and a start only after an inspect", async () => {
    await seedRow({});
    const signal = new AbortController().signal;
    const create = (image: string, runtime: string) =>
      wire(
        "POST",
        "/v1.44/containers/create",
        { name: OWN_CONTAINER },
        // The guard admits only the profile body (#2312); this container name mounts nothing.
        profileCreate({ Runtime: runtime, Mounts: undefined }, { Image: image }),
      );
    for (const [image, runtime] of [
      ["ghcr.io/capybara-hq/capybara-sandbox:latest", "runsc"],
      [SANDBOX_IMAGE, "runc"],
    ] as const) {
      const { route } = await open(isolated);
      await route.attest(signal);
      await expectRefused(route.send(create(image, runtime), signal), "request_refused");
    }
    expect(d.business()).toEqual([]);
    const { route } = await open(isolated);
    await route.attest(signal);
    await route.send(create(SANDBOX_IMAGE, "runsc"), signal);
    await route.attest(signal);
    await expectRefused(
      route.send(wire("POST", `/v1.44/containers/${OWN_CONTAINER}/start`), signal),
      "request_refused",
    );
    const again = await open(isolated);
    await again.route.attest(signal);
    expect(d.business().map((r) => r.path)).toEqual([
      `/v1.44/containers/create?name=${OWN_CONTAINER}`,
    ]);
  });
});

describe("container lifecycle gates", () => {
  const create = () =>
    wire(
      "POST",
      "/v1.44/containers/create",
      { name: OWN_CONTAINER },
      profileCreate({ Runtime: "runsc", Mounts: undefined }),
    );
  const restart = () => wire("POST", `/v1.44/containers/${OWN_CONTAINER}/restart`);
  const unpause = () => wire("POST", `/v1.44/containers/${OWN_CONTAINER}/unpause`);
  const inspect = () => wire("GET", `/v1.44/containers/${OWN_CONTAINER}/json`);

  it("gates restart like start: only after a create and an inspect on this route", async () => {
    await seedRow({});
    const signal = new AbortController().signal;
    const first = await open(isolated);
    await first.route.attest(signal);
    await first.route.send(create(), signal);
    await first.route.attest(signal);
    await expectRefused(first.route.send(restart(), signal), "request_refused");
    const second = await open(isolated);
    await second.route.attest(signal);
    await second.route.send(create(), signal);
    await second.route.attest(signal);
    await second.route.send(inspect(), signal);
    await second.route.attest(signal);
    await second.route.send(restart(), signal);
    expect(d.business().map((r) => r.path)).toEqual([
      `/v1.44/containers/create?name=${OWN_CONTAINER}`,
      `/v1.44/containers/create?name=${OWN_CONTAINER}`,
      `/v1.44/containers/${OWN_CONTAINER}/json`,
      `/v1.44/containers/${OWN_CONTAINER}/restart`,
    ]);
  });

  it("admits unpause only for a container this route has inspected", async () => {
    await seedRow({});
    const signal = new AbortController().signal;
    const first = await open(isolated);
    await first.route.attest(signal);
    await expectRefused(first.route.send(unpause(), signal), "request_refused");
    const second = await open(isolated);
    await second.route.attest(signal);
    await second.route.send(inspect(), signal);
    await second.route.attest(signal);
    await second.route.send(unpause(), signal);
    expect(d.business().map((r) => r.path)).toEqual([
      `/v1.44/containers/${OWN_CONTAINER}/json`,
      `/v1.44/containers/${OWN_CONTAINER}/unpause`,
    ]);
  });
});

describe("names bound to the route's device (C4b, review)", () => {
  const OWN_EGRESS = `cap-device-${DEVICE_ID}-egress`;
  const ID = "e9".repeat(32);
  const create = (name: string, image: string) =>
    wire(
      "POST",
      "/v1.44/containers/create",
      { name },
      profileCreate({ Runtime: "runsc", Mounts: undefined }, { Image: image }),
    );
  async function refusedAll(sends: string[]) {
    for (const text of sends) {
      const { route } = await open(isolated);
      await route.attest(new AbortController().signal);
      await expectRefused(route.send(text, new AbortController().signal), "request_refused");
    }
    expect(d.business()).toEqual([]);
  }

  it("refuses a create under another device's or a foreign name, or on the other image", async () => {
    await seedRow({});
    await refusedAll([
      create(CONTAINER, SANDBOX_IMAGE),
      create("cap-device-d7-egress", EGRESS_IMAGE),
      create("cap-anything", SANDBOX_IMAGE),
      create(OWN_EGRESS, SANDBOX_IMAGE),
      create(OWN_CONTAINER, EGRESS_IMAGE),
    ]);
  });

  it("refuses a network create other than the device's own network and the egress network", async () => {
    await seedRow({});
    const network = (Name: string) => wire("POST", "/v1.44/networks/create", {}, { Name });
    await refusedAll([
      network("cap-device-d7-net"),
      network("cap-other"),
      network(`cap-device-${DEVICE_ID}-egress`),
    ]);
  });

  it("removes by Id only the egress proxy's Id an inspect on this route answered", async () => {
    await seedRow({});
    const signal = new AbortController().signal;
    d.reply = (r) =>
      r.method === "GET" &&
      [OWN_EGRESS, CONTAINER, ID].some((x) => r.path === `/v1.44/containers/${x}/json`)
        ? jsonReply(200, { Id: ID, Name: `/${OWN_EGRESS}`, Config: { Image: EGRESS_IMAGE } })
        : undefined;
    const remove = wire("DELETE", `/v1.44/containers/${ID}`, { force: "true", v: "false" });
    // Unseen on this route, or seen only under another name: refused, nothing sent.
    const unseen = await open(isolated);
    await unseen.route.attest(signal);
    await expectRefused(unseen.route.send(remove, signal), "request_refused");
    const other = await open(isolated);
    await other.route.attest(signal);
    await other.route.send(wire("GET", `/v1.44/containers/${CONTAINER}/json`), signal);
    await other.route.attest(signal);
    await expectRefused(other.route.send(remove, signal), "request_refused");
    const keyed = await open(isolated);
    await keyed.route.attest(signal);
    await keyed.route.send(wire("GET", `/v1.44/containers/${OWN_EGRESS}/json`), signal);
    await keyed.route.attest(signal);
    await expectRefused(
      keyed.route.send(wire("DELETE", `/v1.44/containers/${ID}`, { link: "true" }), signal),
      "request_refused",
    );
    const seen = await open(isolated);
    await seen.route.attest(signal);
    await seen.route.send(wire("GET", `/v1.44/containers/${OWN_EGRESS}/json`), signal);
    await seen.route.attest(signal);
    await seen.route.send(remove, signal);
    expect(d.business().map((r) => `${r.method} ${r.path}`)).toEqual([
      `GET /v1.44/containers/${CONTAINER}/json`,
      `GET /v1.44/containers/${OWN_EGRESS}/json`,
      `GET /v1.44/containers/${OWN_EGRESS}/json`,
      // The guard's own inspect of the Id, then the removal.
      `GET /v1.44/containers/${ID}/json`,
      `DELETE /v1.44/containers/${ID}?force=true&v=false`,
    ]);
  });
});

describe("image pulls", () => {
  const pull = () => wire("POST", "/v1.44/images/create", { fromImage: EGRESS_IMAGE });
  const streamed = (body: string) => (r: { path: string }) =>
    r.path.startsWith("/v1.44/images/create") ? jsonReply(200, body, "chunked") : undefined;

  it("reads a progress stream longer than 4 MiB line by line and answers its last status", async () => {
    await seedRow({});
    const line = `{"status":"Downloading","progressDetail":{"current":1,"total":2},"id":"${"f".repeat(12)}"}\n`;
    const body =
      line.repeat(Math.ceil((5 * 1024 * 1024) / line.length)) + '{"status":"Downloaded"}\n';
    expect(body.length).toBeGreaterThan(4 * 1024 * 1024);
    d.reply = streamed(body);
    const { route } = await open(isolated);
    const signal = new AbortController().signal;
    await route.attest(signal);
    await expect(route.send(pull(), signal)).resolves.toEqual({ status: "Downloaded" });
  });

  it("refuses a progress line over 64 KiB as an unknown outcome", async () => {
    await seedRow({});
    d.reply = streamed(`{"status":"${"x".repeat(65 * 1024)}"}\n{"status":"Downloaded"}\n`);
    const { route } = await open(isolated);
    const signal = new AbortController().signal;
    await route.attest(signal);
    await expectOutcomeUnknown(route.send(pull(), signal));
  });

  it("treats an error line in the stream as a failed pull", async () => {
    await seedRow({});
    d.reply = streamed(
      '{"status":"Pulling"}\n{"errorDetail":{"message":"manifest unknown"},"error":"manifest unknown"}\n',
    );
    const { route } = await open(isolated);
    const signal = new AbortController().signal;
    await route.attest(signal);
    await expectRefused(route.send(pull(), signal), "pull_failed");
  });
});

/**
 * The transport's short attached exec (spec §2.7): an exec create, its inspect, then `start` with a
 * 101 upgrade carrying one stdin frame and the framed stdout read to the end. A tunnel is terminal
 * in the guard, so the next attest runs on a fresh connection: the one dial the route makes after
 * a completed tunnel, never after a lost connection.
 */
describe("attached execs", () => {
  const EXEC = "e".repeat(63) + "1";
  const execCreate = () =>
    wire(
      "POST",
      `/v1.44/containers/${CONTAINER}/exec`,
      {},
      {
        Cmd: ["/opt/cap/supervisor", "version"],
        User: "0",
        WorkingDir: "/",
        Env: [],
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Privileged: false,
      },
    );
  const execInspect = () => wire("GET", `/v1.44/exec/${EXEC}/json`);
  const start = (body: object = { Detach: false, Tty: false }) =>
    wire("POST", `/v1.44/exec/${EXEC}/start`, {}, body);
  const frame = agentFrame({ agentDigest: "a".repeat(64), v: 2 });
  const result = agentFrame({ ok: true, t: "result", value: { contract: 2 } });
  function script() {
    d.reply = (r) =>
      r.method === "POST" && r.path === `/v1.44/containers/${CONTAINER}/exec`
        ? jsonReply(201, { Id: EXEC })
        : r.path === `/v1.44/exec/${EXEC}/json`
          ? jsonReply(200, { ID: EXEC, Running: false })
          : undefined;
  }
  async function prepared() {
    if (!(await row())) await seedRow({});
    script();
    const opened = await open(isolated);
    const signal = new AbortController().signal;
    await opened.route.attest(signal);
    await opened.route.send(execCreate(), signal);
    await opened.route.attest(signal);
    await opened.route.send(execInspect(), signal);
    await opened.route.attest(signal);
    return { ...opened, signal };
  }
  afterEach(() => {
    d.tunnel = undefined;
    d.stdins.length = 0;
  });

  it("sends the one stdin frame, answers the demultiplexed stdout, then attests on a fresh connection", async () => {
    const { route, signal } = await prepared();
    d.tunnel = (_r, stdin) =>
      completeFrame(stdin)
        ? multiplexed([2, "diagnostics"], [1, result.subarray(0, 5)], [1, result.subarray(5)])
        : undefined;
    const dials = relay.dials;
    await expect(route.attach(start(), frame, signal)).resolves.toEqual(result);
    expect(d.stdins).toEqual([frame]);
    const startRequest = d.requests.find((r) => r.path === `/v1.44/exec/${EXEC}/start`);
    expect(startRequest?.head).toMatch(/^upgrade: tcp$/im);
    expect(JSON.parse(String(startRequest?.body))).toEqual({ Detach: false, Tty: false });
    // The tunnel closed the connection: the next attest dials once, then that connection is held.
    await expect(route.attest(signal)).resolves.toMatchObject({ imagesReady: true });
    await route.send(wire("GET", `/v1.44/containers/${CONTAINER}/json`), signal);
    await route.attest(signal);
    expect(relay.dials).toBe(dials + 1);
    const connections = d.business().map((r) => r.connection);
    expect(connections.at(-1)).not.toBe(connections[0]);
    // One start per exec: a second attach of the same exec is refused before anything is sent.
    await expectRefused(route.attach(start(), frame, signal), "request_refused");
  });

  it("runs the agent's kill on this device's instance with the pinned images missing, and nothing else", async () => {
    await seedRow({});
    d.images.clear();
    const TAG = "01d1a949-e568-7000-8000-000000000007";
    const own = (sub: string, container = SIM_CONTAINER, ids = [TAG]) =>
      wire(
        "POST",
        `/v1.44/containers/${container}/exec`,
        {},
        {
          Cmd: ["/opt/cap/supervisor", sub, ...ids],
          User: "0",
          WorkingDir: "/",
          Env: [],
          AttachStdin: true,
          AttachStdout: true,
          AttachStderr: true,
          Tty: false,
          Privileged: false,
        },
      );
    d.reply = (r) =>
      r.method === "POST" && r.path === `/v1.44/containers/${SIM_CONTAINER}/exec`
        ? jsonReply(201, { Id: EXEC })
        : r.path === `/v1.44/exec/${EXEC}/json`
          ? jsonReply(200, { ID: EXEC, Running: false })
          : undefined;
    d.tunnel = (_r, stdin) => (completeFrame(stdin) ? multiplexed([1, result]) : undefined);
    const signal = new AbortController().signal;
    const { route } = await open(isolated);
    await route.attest(signal);
    await route.send(own("kill"), signal);
    await route.attest(signal);
    await route.send(execInspect(), signal);
    await route.attest(signal);
    await expect(route.attach(start(), frame, signal)).resolves.toEqual(result);
    // Any other verb, an empty kill, or another device's instance stays behind the images.
    for (const text of [
      own("status"),
      own("kill", SIM_CONTAINER, []),
      own("kill", `cap-device-${ID_I}-g${allocation(1)}`),
      own("kill", CONTAINER),
    ]) {
      const refused = await open(isolated);
      await refused.route.attest(signal);
      await expectRefused(refused.route.send(text, signal), "images_missing");
    }
    expect(d.business().map((r) => `${r.method} ${r.path}`)).toEqual([
      `POST /v1.44/containers/${SIM_CONTAINER}/exec`,
      `GET /v1.44/exec/${EXEC}/json`,
      `POST /v1.44/exec/${EXEC}/start`,
    ]);
  });

  it("refuses an attach for an exec this route did not create and inspect, sending nothing", async () => {
    await seedRow({});
    script();
    const signal = new AbortController().signal;
    const fresh = await open(isolated);
    await fresh.route.attest(signal);
    await expectRefused(fresh.route.attach(start(), frame, signal), "request_refused");
    const created = await open(isolated);
    await created.route.attest(signal);
    await created.route.send(execCreate(), signal);
    await created.route.attest(signal);
    await expectRefused(created.route.attach(start(), frame, signal), "request_refused");
    expect(d.requests.filter((r) => r.path.endsWith("/start"))).toEqual([]);
  });

  it("refuses a plain exec start and an attach body other than the transport's", async () => {
    const { route, signal } = await prepared();
    await expectRefused(route.send(start({ Detach: true }), signal), "request_refused");
    const again = await prepared();
    await expectRefused(
      again.route.attach(start({ Detach: false, Tty: true }), frame, again.signal),
      "request_refused",
    );
    expect(d.requests.filter((r) => r.path.endsWith("/start"))).toEqual([]);
  });

  it("is outcome_unknown, never replayed, when the stream ends inside a frame", async () => {
    const { route, signal } = await prepared();
    d.tunnel = (_r, stdin) =>
      completeFrame(stdin) ? multiplexed([1, result]).subarray(0, 12) : undefined;
    const dials = relay.dials;
    await expectOutcomeUnknown(route.attach(start(), frame, signal));
    // The route is dead: no fresh dial, no second start.
    await expectRefused(route.attest(signal), "connection_lost");
    expect(relay.dials).toBe(dials);
    expect(d.requests.filter((r) => r.path.endsWith("/start"))).toHaveLength(1);
  });

  it("is outcome_unknown on an unknown stream type or a non-zero header byte", async () => {
    for (const bad of [
      Buffer.concat([Buffer.from([3, 0, 0, 0, 0, 0, 0, 1]), Buffer.from("x")]),
      Buffer.concat([Buffer.from([1, 1, 0, 0, 0, 0, 0, 1]), Buffer.from("x")]),
    ]) {
      const { route, signal } = await prepared();
      d.tunnel = (_r, stdin) => (completeFrame(stdin) ? bad : undefined);
      await expectOutcomeUnknown(route.attach(start(), frame, signal));
    }
  });

  it("reports whether the pinned images are present in the attest proof", async () => {
    await seedRow({});
    d.images.delete(EGRESS_IMAGE);
    const { route } = await open(isolated);
    await expect(route.attest(new AbortController().signal)).resolves.toMatchObject({
      imagesReady: false,
    });
  });
});

describe("enrollment", () => {
  it("checks fresh shared proof on automatic enrollment, reconnect and before pulls", async () => {
    const info = sharedWithoutArmor();
    relay.target(guards.sharedWork);
    d.images.clear();
    d.info = { ...info, PidsLimit: false };
    await expect(open(isolated)).rejects.toThrow();
    expect(await row()).toBeUndefined();
    d.info = info;
    const first = await open(isolated);
    const enrolled = await row();
    expect(enrolled).toMatchObject({ mode: "paired", generation: 1, enrolled_by: "system" });
    first.close();
    const next = await open(isolated);
    try {
      const signal = new AbortController().signal;
      d.info = { ...info, SwapLimit: false };
      await expect(next.route.attest(signal)).rejects.toThrow();
      await expect(
        next.route.send(wire("POST", "/v1.44/images/create", { fromImage: EGRESS_IMAGE }), signal),
      ).rejects.toThrow();
      expect(d.business()).toEqual([]);
      expect(await row()).toEqual(enrolled);
    } finally {
      next.close();
    }
  });

  it("enrolls automatically on the first fully successful attest, audited as the system", async () => {
    const opened = await open(isolated);
    const enrolled = await row();
    expect(enrolled).toMatchObject({
      deployment_id: DEPLOYMENT,
      mode: "paired",
      generation: 1,
      enrolled_by: "system",
    });
    expect(opened.route.engineId).toBe(enrolled?.engine_id);
    const events = await audits();
    expect(events).toEqual([
      {
        action: "device_engine.enrolled",
        actor_account_id: null,
        org_id: null,
        detail: { mode: "paired", generation: 1, enrolledBy: "system" },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain(enrolled?.engine_tag);
  });

  it("refuses automatic enrollment while a Docker device exists in any org", async () => {
    await seedDockerDevice();
    await expectRefused(open(isolated), "not_enrolled");
    expect(await row()).toBeUndefined();
    expect(await audits()).toEqual([]);
  });

  it("refuses the human enrollment while a Docker device exists, deleted ones included, and changes nothing", async () => {
    relay.target(guards.manual, true);
    const answer: AttestAnswer = await routes().measure(new AbortController().signal);
    const removeDevices = () =>
      asPlatform("test removes the Docker devices", () =>
        db().deleteFrom("devices").where("provider", "=", "device-docker").execute(),
      );
    const refusal =
      /delete every Docker device first.*then run capybara device-engine enroll again/s;
    // No record yet: the operator's first enrollment is refused like the automatic one.
    await seedDockerDevice();
    await expect(pairings().reenroll(answer, DEPLOYMENT)).rejects.toThrow(refusal);
    expect(await row()).toBeUndefined();
    // A record and only a deleted device (it may still owe stops): refused, nothing written.
    await removeDevices();
    const seeded = await seedRow({ tag: "b".repeat(64), mode: "paired" });
    await seedDockerDevice({ deleted: true });
    await expect(pairings().reenroll(answer, DEPLOYMENT)).rejects.toThrow(refusal);
    expect(await row()).toEqual(seeded);
    expect(await audits()).toEqual([]);
    // No Docker device: the same enrollment succeeds.
    await removeDevices();
    await expect(pairings().reenroll(answer, DEPLOYMENT)).resolves.toMatchObject({
      engine_id: seeded.engine_id,
      engine_tag: answer.engineTag,
      mode: "device-only",
      generation: 2,
    });
  });

  it.each([false, true])(
    "remeasures a shared Engine before a manual write (replacement %s)",
    async (replace) => {
      const previous = replace ? await seedRow({ tag: "b".repeat(64) }) : undefined;
      const info = sharedWithoutArmor();
      d.info = info;
      relay.target(guards.shared, true);
      const cli = await openDeviceEngineCli(config, {
        logger: createLogger("error", { write: () => {} }),
      });
      const measure = () => cli.measure(new AbortController().signal);
      try {
        await expect(measure()).resolves.toMatchObject({
          apparmor: false,
          peerSharedRunsc: true,
          allowMissingSourceForTests: false,
        });
        d.info = { ...info, MemoryLimit: false };
        await expect(measure()).rejects.toThrow();
        await expect(cli.enroll()).rejects.toThrow("Measure the Engine");
        for (const change of [
          { ID: randomUUID() },
          { SecurityOptions: ["name=apparmor", "name=seccomp,profile=builtin"] },
          { PidsLimit: false },
        ]) {
          d.info = info;
          await measure();
          d.info = { ...info, ...change };
          await expect(cli.enroll()).rejects.toThrow();
          expect(await row()).toEqual(previous);
          expect(await audits()).toEqual([]);
          await expect(cli.enroll()).rejects.toThrow("Measure the Engine");
        }
        d.info = info;
        await measure();
        const before = relay.dials;
        await expect(cli.enroll()).resolves.toMatchObject({
          enrolled: true,
          mode: "paired",
          generation: replace ? 2 : 1,
        });
        expect(relay.dials).toBe(before + 1);
        expect(await audits()).toHaveLength(1);
        expect(d.business()).toEqual([]);
      } finally {
        await cli.close();
      }
    },
  );

  it("refuses the CLI enrollment of a guard with the test-only source opt-out, with no test seam", async () => {
    // The CLI opens its own app: production wiring, no DEVICE_ENGINE_TEST_SOURCE override.
    const cli = await openDeviceEngineCli(config, {
      logger: createLogger("error", { write: () => {} }),
    });
    try {
      expect((await cli.measure(new AbortController().signal)).allowMissingSourceForTests).toBe(
        true,
      );
      await expect(cli.enroll()).rejects.toThrow(/DEVICE_ENGINE_ALLOW_MISSING_SOURCE_FOR_TESTS/);
    } finally {
      await cli.close();
    }
    expect(await row()).toBeUndefined();
    expect(await audits()).toEqual([]);
  });

  it("takes the deployment lock outside the transaction that writes the record", async () => {
    const lock = k.app.get(LockService);
    const tx = k.app.get(TransactionHost);
    const order: string[] = [];
    const run = lock.run.bind(lock);
    vi.spyOn(lock, "run").mockImplementation(async (key, opts, fn) => {
      order.push(`lock ${key} in-tx=${currentStore() !== undefined}`);
      return run(key, opts, async (handle) => {
        const out = await fn(handle);
        order.push("lock released");
        return out;
      });
    });
    const txRun = tx.run.bind(tx);
    vi.spyOn(tx, "run").mockImplementation(((fn: () => unknown, o?: unknown) => {
      order.push("transaction");
      return txRun(fn as never, o as never);
    }) as typeof tx.run);
    await open(isolated);
    // The spy sees every transaction in the app, background jobs' included: read from the lock on.
    const at = order.indexOf("lock device-engine-pairing in-tx=false");
    expect(order.filter((entry) => entry.startsWith("lock device-engine-pairing"))).toEqual([
      "lock device-engine-pairing in-tx=false",
    ]);
    const held = order.slice(at, order.indexOf("lock released", at) + 1);
    expect(held[0]).toBe("lock device-engine-pairing in-tx=false");
    expect(held.at(-1)).toBe("lock released");
    expect(held).toContain("transaction");
  });

  it("enrolls exactly once under concurrent first enrollments, and the key admits one row", async () => {
    const answer = await routes().measure(new AbortController().signal);
    const other = { ...answer, engineTag: "e".repeat(64) };
    const results = await Promise.all([
      pairings().enrollAutomatically(answer),
      pairings().enrollAutomatically(other),
    ]);
    expect(results[0].engine_id).toBe(results[1].engine_id);
    expect(await db().selectFrom("device_engine_pairings").selectAll().execute()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
    // Without the lock the single-row key still refuses a second row.
    await expect(
      db()
        .insertInto("device_engine_pairings")
        .values({
          deployment_id: DEPLOYMENT,
          engine_id: randomUUID(),
          engine_tag: "d".repeat(64),
          mode: "paired",
          enrolled_by: "system",
        })
        .execute(),
    ).rejects.toThrow(/duplicate key/);
    await expect(
      sql`INSERT INTO capybara.device_engine_pairings
            (singleton, deployment_id, engine_id, engine_tag, mode, enrolled_by)
          VALUES (false, ${DEPLOYMENT}, ${randomUUID()}, ${"c".repeat(64)}, 'paired', 'system')`.execute(
        db(),
      ),
    ).rejects.toThrow(/check constraint/);
  });

  it("raises device-only to paired on the first paired attest of the same Engine, audited", async () => {
    const seeded = await seedRow({ mode: "device-only" });
    await suspendCall(await open(isolated));
    const raised = await row();
    expect(raised).toMatchObject({
      mode: "paired",
      engine_id: seeded.engine_id,
      generation: seeded.generation,
      engine_tag: seeded.engine_tag,
    });
    expect(await audits()).toEqual([
      {
        action: "device_engine.mode_raised",
        actor_account_id: null,
        org_id: null,
        detail: { from: "device-only", to: "paired", generation: 1 },
      },
    ]);
  });

  it("refuses both other directions: a paired attest of another Engine, and paired to device-only", async () => {
    await seedRow({ mode: "device-only", tag: "a".repeat(64) });
    await expectRefused(
      open(isolated).then((o) => suspendCall(o)),
      "tag_mismatch",
    );
    expect((await row())?.mode).toBe("device-only");
    await asPlatform("test", () => db().deleteFrom("device_engine_pairings").execute());
    const paired = await seedRow({ mode: "paired" });
    relay.target(guards.deviceOnly);
    await expectRefused(
      open(inProcess({ value: true })).then((o) => suspendCall(o)),
      "mode_mismatch",
    );
    expect(await row()).toEqual(paired);
    expect(await audits()).toEqual([]);
    expect(d.business()).toEqual([]);
  });

  it.each([
    { existing: false, stage: "count" },
    { existing: true, stage: "count" },
    { existing: false, stage: "audit" },
    { existing: true, stage: "audit" },
  ])(
    "rolls back manual pairing on deployment lock loss at $stage (existing=$existing)",
    async ({ existing, stage }) => {
      if (existing) await seedRow({ tag: "b".repeat(64), mode: "paired" });
      const before = await row();
      const prior = await audits();
      relay.target(guards.manual, true);
      const answer = await routes().measure(new AbortController().signal);
      const lease = new AbortController();
      const lock = k.app.get(LockService);
      const run = lock.run.bind(lock);
      vi.spyOn(lock, "run").mockImplementation((key, opts, fn) =>
        run(key, opts, (handle) =>
          fn(key === "device-engine-pairing" ? { ...handle, lost: lease.signal } : handle),
        ),
      );
      let reached!: () => void;
      let resume!: () => void;
      const entered = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const service = pairings();
      if (stage === "count") {
        const count = service.dockerDeviceCount.bind(service);
        vi.spyOn(service, "dockerDeviceCount").mockImplementationOnce(async () => {
          const result = await count();
          reached();
          await gate;
          return result;
        });
      } else {
        const audit = identityAudit.audit;
        vi.spyOn(identityAudit, "audit").mockImplementation(async (db, event) => {
          await audit(db, event);
          if (event.action === (existing ? "device_engine.reenrolled" : "device_engine.enrolled")) {
            reached();
            await gate;
          }
        });
      }
      const pending = service.reenroll(answer, DEPLOYMENT);
      await Promise.race([entered, pending]);
      const error = new Error("deployment lock lost");
      lease.abort(error);
      resume();
      const result = await pending.catch((reason: unknown) => reason);
      expect(await row()).toEqual(before);
      expect(await audits()).toEqual(prior);
      expect(result).toBe(error);
    },
  );

  it("re-enrolls by a human: only engine_tag, mode and generation change, no other row is touched", async () => {
    const seeded = await seedRow({ tag: "b".repeat(64), mode: "paired" });
    relay.target(guards.manual, true);
    const answer: AttestAnswer = await routes().measure(new AbortController().signal);
    // Any insert, update or delete on another kernel table (the 0279 and 0282 cleanup, stop
    // and allocation tables included) fails the re-enrollment.
    const owner = new pg.Client({ connectionString: pgc.url });
    await owner.connect();
    await owner.query(`DO $$
      DECLARE t text;
      BEGIN
        CREATE OR REPLACE FUNCTION capybara.test_untouchable() RETURNS trigger
          LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''touched %'', TG_TABLE_NAME; END';
        FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'capybara'
          AND tablename NOT IN ('device_engine_pairings', 'audit_events') LOOP
          EXECUTE format('CREATE TRIGGER test_untouchable BEFORE INSERT OR UPDATE OR DELETE ON capybara.%I
            FOR EACH STATEMENT EXECUTE FUNCTION capybara.test_untouchable()', t);
        END LOOP;
      END $$`);
    try {
      await pairings().reenroll(answer, DEPLOYMENT);
    } finally {
      await owner.query(`DO $$
        DECLARE t text;
        BEGIN
          FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'capybara'
            AND tablename NOT IN ('device_engine_pairings', 'audit_events') LOOP
            EXECUTE format('DROP TRIGGER IF EXISTS test_untouchable ON capybara.%I', t);
          END LOOP;
          DROP FUNCTION IF EXISTS capybara.test_untouchable();
        END $$`);
      await owner.end();
    }
    const after = await row();
    expect(after).toMatchObject({
      engine_id: seeded.engine_id,
      deployment_id: seeded.deployment_id,
      engine_tag: answer.engineTag,
      mode: "device-only",
      generation: 2,
      enrolled_by: "operator",
    });
    expect(await audits()).toEqual([
      {
        action: "device_engine.reenrolled",
        actor_account_id: null,
        org_id: null,
        detail: {
          fromMode: "paired",
          mode: "device-only",
          generation: 2,
          engineChanged: true,
          enrolledBy: "operator",
        },
      },
    ]);
    relay.target(guards.deviceOnly);
    // After the human re-enrollment the device-only placement works again.
    await expect(suspendCall(await open(inProcess({ value: true })))).resolves.toEqual({
      value: null,
    });
  });
});

/**
 * C4a over the real guard (core#2312): every lifecycle and file method of the Docker transport,
 * each dispatch on its own production route, against an Engine with Docker's semantics. Every
 * request reaches the Engine only through the guard's allowlist, the create body included.
 */
describe("the Docker transport over the guard", () => {
  const route = () => open(isolated);
  async function provisioned() {
    await seedRow({});
    const sim = startDockerSim(d, AGENT_DIGEST);
    const base = dockerProfile(await route());
    await transportCall(await route(), base, { method: "createFileSystem" });
    const created = await transportCall(await route(), base, {
      method: "create",
      publicNetwork: SIM_ALLOWED,
    });
    const resourceId = (created.value as { resourceId: string }).resourceId;
    const profile = { ...base, identity: { ...base.identity, resourceId } };
    return {
      sim,
      profile,
      call: async (work: DockerWork) => transportCall(await route(), profile, work),
    };
  }

  it("ledger Route.admit refuses unpause even after a successful exact inspect", async () => {
    const { sim, profile, call } = await provisioned();
    await call({ method: "suspend" });
    const signal = new AbortController().signal;
    const path = `/v1.44/containers/${SIM_CONTAINER}`;
    const transport = await import("../../src/sandbox/provider-transports/docker.js");
    // Replace only the caller. Exercise the production ledger route and its
    // ordinary inspect prerequisite, so that prerequisite cannot mask a missing guard.
    let before = -1;
    vi.spyOn(transport, "stopDockerLaunches").mockImplementationOnce(async (ledger) => {
      await ledger.attest(signal);
      expect(await ledger.send(wire("GET", `${path}/json`), signal)).toMatchObject({
        Id: profile.identity.resourceId,
      });
      await ledger.attest(signal);
      before = d.requests.length;
      await ledger.send(wire("POST", `${path}/unpause`), signal);
    });
    await expectRefused(
      routes().stopLaunches(
        profile,
        ["01912345-0000-7000-8000-000000000001"],
        signal,
        async () => {},
      ),
      "request_refused",
    );
    expect(d.requests).toHaveLength(before);
    expect(sim.containers.get(SIM_CONTAINER)?.status).toBe("paused");
  });

  it("pulls the missing images, creates the file system and the instance, and prepares the agent", async () => {
    d.images = new Set();
    const { sim, profile } = await provisioned();
    expect([...d.images].sort()).toEqual([EGRESS_IMAGE, SANDBOX_IMAGE].sort());
    expect([...sim.volumes.keys()].sort()).toEqual(
      [`${SIM_FS}-skills`, `${SIM_FS}-state`, `${SIM_FS}-ws`].sort(),
    );
    const instance = sim.containers.get(SIM_CONTAINER);
    expect(instance).toMatchObject({ id: profile.identity.resourceId, status: "running" });
    expect(instance?.body).toEqual(dockerContainerBody(profile));
    expect(instance?.body).toMatchObject({
      HostConfig: { CapDrop: ["ALL"], CapAdd: ["CHOWN", "KILL", "SETGID", "SETUID"] },
    });
    expect(sim.frames.map((f) => f.sub)).toEqual(["settle", "harden", "version"]);
    // Every agent exec is the supervisor started as root, and each tunnel ended its connection.
    const execs = d.business().filter((r) => r.path.endsWith("/exec"));
    for (const exec of execs)
      expect(JSON.parse(exec.body.toString())).toMatchObject({
        Cmd: ["/opt/cap/supervisor", expect.any(String)],
        User: "0",
        Env: [],
      });
    const starts = d.business().filter((r) => /\/exec\/[0-9a-f]{64}\/start$/.test(r.path));
    expect(starts).toHaveLength(3);
    expect(new Set(starts.map((r) => r.connection)).size).toBe(3);
  });

  it("removes an instance whose agent fails its version check, so later work finds it gone", async () => {
    await seedRow({});
    const sim = startDockerSim(d, AGENT_DIGEST);
    const base = dockerProfile(await route());
    await transportCall(await route(), base, { method: "createFileSystem" });
    sim.agent = (sub, value) =>
      sub === "version"
        ? {
            t: "result",
            ok: true,
            value: { ...(value as { value: object }).value, treeSha256: "e".repeat(64) },
          }
        : value;
    await expect(
      transportCall(await route(), base, { method: "create", publicNetwork: SIM_ALLOWED }),
    ).rejects.toThrow("does not match the pinned version");
    expect(sim.containers.has(SIM_CONTAINER)).toBe(false);
    expect(d.business().map((r) => `${r.method} ${r.path}`)).toContain(
      `DELETE /v1.44/containers/${SIM_CONTAINER}?force=true&v=false`,
    );
    const resourceId = "e".repeat(64);
    const profile = { ...base, identity: { ...base.identity, resourceId } };
    await expect(
      transportCall(await route(), profile, { method: "stat", path: "/workspace", ...SIM_NET }),
    ).rejects.toBeInstanceOf(SandboxGoneError);
  });

  it("leaves the instance to the kernel's owed destroy when the route dies before its removal", async () => {
    // The version exec's tunnel is lost after its write: the route is dead, so the removal of the
    // started instance cannot be sent. The kernel's row stays creating without a handle, and its
    // next use destroys the name before anything works (sandbox.service.test.ts, "interrupted
    // create").
    await seedRow({});
    const sim = startDockerSim(d, AGENT_DIGEST);
    const base = dockerProfile(await route());
    await transportCall(await route(), base, { method: "createFileSystem" });
    let starts = 0;
    relay.intercept = (line) =>
      /^POST \/v1\.44\/exec\/[0-9a-f]{64}\/start /.test(line) && ++starts === 3
        ? "drop"
        : undefined;
    const error = await transportCall(await route(), base, {
      method: "create",
      publicNetwork: SIM_ALLOWED,
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(isSandboxOperationOutcomeUnknownError(error)).toBe(true);
    expect(sim.containers.get(SIM_CONTAINER)?.status).toBe("running");
    expect(d.business().some((r) => r.method === "DELETE")).toBe(false);
  });

  it("writes, reads, stats, lists and scans through attached agent execs", async () => {
    const { sim, call } = await provisioned();
    const bytes = new Uint8Array(Buffer.from("# app\n"));
    await expect(
      call({
        method: "writeFile",
        path: "/workspace/app/AGENTS.md",
        bytes,
        writeRoots: ["/workspace"],
        ...SIM_NET,
      }),
    ).resolves.toEqual({ value: null });
    expect(sim.files.get("/workspace/app/AGENTS.md")?.toString()).toBe("# app\n");
    await expect(
      call({ method: "readFile", path: "/workspace/app/AGENTS.md", maxBytes: 3, ...SIM_NET }),
    ).resolves.toEqual({ value: { data: Buffer.from("# a"), truncated: true } });
    await expect(
      call({ method: "readFile", path: "/workspace/none", maxBytes: 3, ...SIM_NET }),
    ).resolves.toEqual({ value: null });
    await expect(
      call({ method: "stat", path: "/workspace/app/AGENTS.md", ...SIM_NET }),
    ).resolves.toEqual({
      value: { size: 6, isDir: false },
    });
    await expect(call({ method: "list", path: "/workspace", limit: 10 })).resolves.toEqual({
      value: { entries: [{ name: "app", isDir: true }], truncated: false },
    });
    await expect(call({ method: "scan", path: "/workspace" })).resolves.toEqual({
      value: [{ path: "/workspace/app", suggestedName: "app" }],
    });
    // Each frame carried the pin; the file bytes travelled only in the frame.
    for (const { frame } of sim.frames)
      expect(frame).toMatchObject({ v: 2, agentDigest: AGENT_DIGEST });
    expect(d.business().some((r) => r.body.toString().includes("IyBhcHAK"))).toBe(false);
  });

  it("suspends, resumes with settle and harden, destroys and keeps the files until the file system goes", async () => {
    const { sim, call } = await provisioned();
    await call({ method: "suspend" });
    expect(sim.containers.get(SIM_CONTAINER)?.status).toBe("paused");
    sim.frames.length = 0;
    await expect(call({ method: "resume", live: [], ...SIM_NET })).resolves.toEqual({
      value: "resumed",
    });
    expect(sim.containers.get(SIM_CONTAINER)?.status).toBe("running");
    expect(sim.frames.map((f) => f.sub)).toEqual(["settle", "harden", "version"]);
    await expect(call({ method: "destroy", fence: "9" })).resolves.toEqual({ value: null });
    expect(sim.containers.size).toBe(0);
    expect(sim.volumes.size).toBe(3);
    await expect(call({ method: "resume", live: [], ...SIM_NET })).resolves.toEqual({
      value: "gone",
    });
    await expect(call({ method: "destroyByName", name: SIM_FS, fence: null })).resolves.toEqual({
      value: null,
    });
    await expect(call({ method: "destroyFileSystem" })).resolves.toEqual({ value: null });
    expect(sim.volumes.size).toBe(0);
    await expect(call({ method: "destroyFileSystemByName", name: SIM_FS })).resolves.toEqual({
      value: null,
    });
  });

  it("stops and retires by name over the guard, keeping every volume", async () => {
    const { sim, profile } = await provisioned();
    const opened = await route();
    const stopRoute = {
      ...opened.route,
      cleanupCredentialRef: "local",
      verifyStop: async () => true,
      authorizeRetirement: async () => true,
    };
    const target: StopTarget = {
      ...profile.identity,
      instanceId: profile.identity.resourceId,
      obligation: { kind: "shutdown" },
      owedAtMs: 1,
      transport: { kind: "docker", ...profile.identity, cleanupCredentialRef: "local" },
      check: async () => {},
    };
    await withOrgScope("org", () =>
      retireDockerInstance(stopRoute, profile, target, new AbortController().signal),
    );
    // The retirement removes the instance and the device's egress proxy; the volumes stay.
    expect([...sim.containers.keys()]).toEqual([]);
    expect(sim.volumes.size).toBe(3);
    expect(d.business().map((r) => `${r.method} ${r.path}`)).toContain(
      `POST /v1.44/containers/${SIM_CONTAINER}/stop?t=5`,
    );
    // a later destroy finds both gone and succeeds; so does the retirement again
    await expect(
      transportCall(await route(), profile, { method: "destroy", fence: "9" } as DockerWork),
    ).resolves.toEqual({ value: null });
    const again = { ...stopRoute, ...(await route()).route };
    await withOrgScope("org", () =>
      retireDockerInstance(again, profile, target, new AbortController().signal),
    );
    expect(d.networks.has(`${SIM_FS}-net`)).toBe(false);
  });

  it.each([
    ["shared PID namespace", { PidMode: "host" }],
    ["missing capabilities", { CapAdd: null }],
    ["empty capabilities", { CapAdd: [] }],
    ["partial capabilities", { CapAdd: ["CHOWN", "KILL", "SETUID"] }],
    ["duplicate capabilities", { CapAdd: ["CHOWN", "KILL", "SETUID", "KILL"] }],
    ["extra capabilities", { CapAdd: ["CHOWN", "KILL", "SETUID", "SETGID", "DAC_OVERRIDE"] }],
    ["substituted capabilities", { CapAdd: ["CHOWN", "KILL", "SETUID", "SETPCAP"] }],
  ])("never starts a created container whose inspect shows %s", async (_, override) => {
    await seedRow({});
    const sim = startDockerSim(d, AGENT_DIGEST);
    const profile = dockerProfile(await route());
    await transportCall(await route(), profile, { method: "createFileSystem" });
    sim.inspectHook = (info) => {
      if (info.Name === `/${SIM_CONTAINER}`)
        Object.assign(info.HostConfig as Record<string, unknown>, override);
    };
    await expect(
      transportCall(await route(), profile, { method: "create", publicNetwork: SIM_ALLOWED }),
    ).rejects.toThrow();
    expect(sim.containers.get(SIM_CONTAINER)?.status).toBe("created");
    expect(d.business().some((r) => r.path.endsWith(`${SIM_CONTAINER}/start`))).toBe(false);
  });

  // C4b: commands and the device's egress over the real guard.
  const SIM_EGRESS = `${SIM_FS}-egress`;
  const SIM_NETWORK = `${SIM_FS}-net`;
  const CMD_TAG = "01d1a949-e568-7000-8000-000000000007";
  const command = {
    command: "echo ok",
    timeoutMs: 5000,
    maxOutputBytes: 1000,
    tag: CMD_TAG,
    rules: { writeRoots: "instance" as const, privateHosts: [], publicNetwork: SIM_ALLOWED },
  };

  it("puts the instance on its internal network alone, behind a serving proxy on both networks", async () => {
    const { sim } = await provisioned();
    expect(d.networks.get(SIM_NETWORK)).toMatchObject({ Internal: true, EnableIPv6: false });
    expect(d.networks.get("cap-sandbox")).toMatchObject({
      Internal: false,
      Options: expect.objectContaining({ "com.docker.network.bridge.enable_icc": "false" }),
    });
    const instance = sim.containers.get(SIM_CONTAINER);
    const proxy = sim.containers.get(SIM_EGRESS);
    expect(instance && sim.networksOf(instance)).toEqual([SIM_NETWORK]);
    expect(proxy && sim.networksOf(proxy).sort()).toEqual(["cap-sandbox", SIM_NETWORK].sort());
    expect(proxy?.body.User).toBe("1000");
    expect(proxy?.body.Env).toContain('ALLOW_HOSTS=["example.com"]');
    expect(proxy?.body.Env).toContain('DENIED_CIDRS=["10.0.0.0/8"]');
    expect(sim.egressPath(SIM_CONTAINER, EGRESS_IMAGE)).toBe(true);
    // The proxy was created before the instance, so the instance never ran without its rules.
    const creates = d.business().filter((r) => r.path.startsWith("/v1.44/containers/create"));
    expect(creates.map((r) => r.path)).toEqual([
      `/v1.44/containers/create?name=${SIM_EGRESS}`,
      `/v1.44/containers/create?name=${SIM_CONTAINER}`,
    ]);
  });

  it("checks the live device subnet again before dispatching each command", async () => {
    const { sim, call } = await provisioned();
    const network = d.networks.get(SIM_NETWORK);
    if (!network) throw new Error("missing device network");
    const op = { method: "exec", req: command, networkFence: "9" } as const;
    await call(op);
    const before = sim.commands.length;
    const original = network.IPAM;
    try {
      network.IPAM = { Driver: "default", Options: {}, Config: [{ Subnet: "172.21.0.0/16" }] };
      await expect(call(op)).rejects.toThrow("IPv4");
      expect(sim.commands).toHaveLength(before);
    } finally {
      network.IPAM = original;
    }
  });

  it("runs, follows and kills commands under the supervisor with the proxy's inspected IPv4", async () => {
    const { sim, call } = await provisioned();
    await expect(call({ method: "exec", req: command, networkFence: "9" })).resolves.toEqual({
      value: { exitCode: 0, timedOut: false, stdout: "ok\n", stderr: "", truncated: false },
    });
    const frame = sim.commands[0]?.frame as { network: { env: Record<string, string> } };
    expect(frame.network.env).toMatchObject({
      HTTP_PROXY: "http://172.20.0.3:3128",
      HTTPS_PROXY: "http://172.20.0.3:3128",
    });
    const background = {
      outputPath: "/workspace/.out/task.log",
      retainUntilMs: Date.now() + 3_600_000,
      taskId: "bt_abcdef",
    };
    const TAG = "01d1a949-e568-7000-8000-000000000008";
    await expect(
      call({
        method: "startBackground",
        req: { ...command, tag: TAG, background },
        networkFence: "9",
      }),
    ).resolves.toEqual({ value: { startedAt: "2026-12-19T00:00:00.000Z" } });
    await expect(call({ method: "backgroundStatus", tag: TAG })).resolves.toMatchObject({
      value: { state: "exited", exitCode: 0 },
    });
    await expect(
      call({ method: "backgroundTail", tag: TAG, fromByte: 0, maxBytes: 16 }),
    ).resolves.toEqual({ value: { stdout: "ok\n", stderr: "", nextByte: 3, truncated: false } });
    await expect(call({ method: "kill", tags: [TAG] })).resolves.toEqual({
      value: { killed: [TAG], stopped: [TAG] },
    });
    expect(sim.commands.map((c) => c.sub)).toEqual(["exec", "background.start"]);
  });

  it("refuses a shared call whose rules changed with nothing sent but the proxy's inspect", async () => {
    const { profile } = await provisioned();
    const before = d.business().length;
    const changed = { method: "stat", path: "/workspace", ...SIM_NET } as DockerWork;
    Object.assign(changed, { publicNetwork: { allowlist: ["other.example"] } });
    await expect(transportCall(await route(), profile, changed)).rejects.toBeInstanceOf(
      NetworkRepublishRequiredError,
    );
    expect(
      d
        .business()
        .slice(before)
        .map((r) => `${r.method} ${r.path}`),
    ).toEqual([`GET /v1.44/containers/${SIM_EGRESS}/json`]);
    // The exclusive holder republishes once; the same shared call then runs.
    await transportCall(await route(), profile, changed, async () => {}, true);
    await expect(transportCall(await route(), profile, changed)).resolves.toBeDefined();
  });

  const BY_ID = /^\/containers\/[0-9a-f]{64}$/;
  it("leaves the instance no egress path at all while its proxy is republished", async () => {
    const { sim, profile } = await provisioned();
    const seen: [string, boolean, string[]][] = [];
    sim.onRequest = (method, path) => {
      const instance = sim.containers.get(SIM_CONTAINER);
      if (path.includes(SIM_EGRESS) || path === "/containers/create" || BY_ID.test(path))
        seen.push([
          `${method} ${path}`,
          sim.egressPath(SIM_CONTAINER, EGRESS_IMAGE),
          instance ? sim.networksOf(instance) : [],
        ]);
    };
    const narrowed = {
      method: "stat",
      path: "/workspace",
      publicNetwork: { allowlist: [] },
      networkFence: "10",
    } as DockerWork;
    await transportCall(await route(), profile, narrowed, async () => {}, true);
    sim.onRequest = undefined;
    const at = (request: string) => seen.find(([r]) => r === request);
    // Served until the delete, none from it until the new proxy serves; the instance never
    // left its internal network.
    // The old proxy goes by its inspected Id, never by its name (review M1).
    const removed = seen.find(([r]) => r.startsWith("DELETE /containers/"));
    expect(removed?.[0]).toMatch(/^DELETE \/containers\/[0-9a-f]{64}$/);
    expect(removed?.[1]).toBe(true);
    expect(at("POST /containers/create")?.[1]).toBe(false);
    expect(at(`POST /containers/${SIM_EGRESS}/start`)?.[1]).toBe(false);
    expect(seen.every(([, , networks]) => networks.join() === SIM_NETWORK)).toBe(true);
    expect(sim.egressPath(SIM_CONTAINER, EGRESS_IMAGE)).toBe(true);
    expect(sim.containers.get(SIM_EGRESS)?.body.Env).toContain("ALLOW_HOSTS=[]");
  });

  it("destroys the device's proxy and internal network with its instance", async () => {
    const { sim, call } = await provisioned();
    await expect(call({ method: "destroy", fence: "9" })).resolves.toEqual({ value: null });
    expect(sim.containers.size).toBe(0);
    expect(d.networks.has(SIM_NETWORK)).toBe(false);
    expect(d.networks.has("cap-sandbox")).toBe(true);
  });

  it("does no work when the agent tree does not match the pin", async () => {
    await seedRow({});
    const sim = startDockerSim(d, "e".repeat(64));
    const profile = dockerProfile(await route());
    await transportCall(await route(), profile, { method: "createFileSystem" });
    await expect(
      transportCall(await route(), profile, { method: "create", publicNetwork: SIM_ALLOWED }),
    ).rejects.toMatchObject({
      code: "agent_digest_mismatch",
    });
    expect(sim.frames.map((f) => f.sub)).toEqual(["settle"]);
  });
});

it.each([
  ["POST", "/containers/create"],
  ["POST", "/containers/name/unpause"],
  ["POST", "/containers/name/start"],
  ["POST", "/images/create"],
  ["POST", "/containers/name/exec", ["/opt/cap/supervisor", "exec"]],
  [
    "POST",
    "/containers/name/exec",
    ["/opt/cap/supervisor", "kill", "01912345-0000-7000-8000-000000000002"],
  ],
  ["GET", "/containers/other/json"],
] as const)(
  "refuses non-ledger actions after revocation %s %s %j",
  async (method, path, cmd = undefined as readonly string[] | undefined) => {
    await seedRow({});
    const opened = await open(isolated);
    const signal = new AbortController().signal;
    await opened.route.attest(signal);
    const profile = dockerProfile(opened, "ab".repeat(32));
    opened.close();
    const transport = await import("../../src/sandbox/provider-transports/docker.js");
    const tags = ["01912345-0000-7000-8000-000000000001"];
    let before = -1;
    vi.spyOn(transport, "stopDockerLaunches").mockImplementationOnce(async (route) => {
      await route.attest(signal);
      before = d.requests.length;
      const query = path === "/images/create" ? { fromImage: SANDBOX_IMAGE } : {};
      await route.send(
        wire(
          method,
          `/v1.44${path.replace("/name/", `/${SIM_CONTAINER}/`)}`,
          query,
          cmd ? { Cmd: cmd } : undefined,
        ),
        signal,
      );
    });
    await expectRefused(
      routes().stopLaunches(profile, tags, signal, async () => {}),
      "request_refused",
    );
    expect(d.requests).toHaveLength(before);
  },
);
