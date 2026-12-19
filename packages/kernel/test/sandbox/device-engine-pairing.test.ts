import { randomUUID } from "node:crypto";
import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  isDeviceRequestNotSent,
  isSandboxOperationOutcomeUnknownError,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type KernelConfig, KernelConfigSchema } from "../../src/config/schema.js";
import { startEnginePeerProbe } from "../../src/extensions/isolated/engine-peer-probe.js";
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
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import { dockerTransport } from "../../src/sandbox/provider-transports/docker.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";
import {
  EGRESS_IMAGE,
  type FakeEngine,
  jsonReply,
  profileCreate,
  SANDBOX_IMAGE,
  shortTmp,
  startFakeEngine,
  startProxyRelay,
  TEST_CALLER_SECRET,
} from "./device-engine-fakes.js";

const ID_D = "0d0d0d0d-1111-4222-8333-444455556666";
const ID_I = "1a1a1a1a-1111-4222-8333-444455556666";
const DEPLOYMENT = "7e57e57e-aaaa-4bbb-8ccc-dddddddddddd";
const OTHER_DEPLOYMENT = "7e57e57e-aaaa-4bbb-8ccc-eeeeeeeeeeee";
const IMAGES = { sandbox: SANDBOX_IMAGE, egress: EGRESS_IMAGE };
const OWNER = { engineGid: process.getgid?.() ?? 0, engineOwnerUid: process.getuid?.() ?? 0 };
const CONTAINER = "cap-device-d7-g1";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let d: FakeEngine;
let i: FakeEngine;
let relay: Awaited<ReturnType<typeof startProxyRelay>>;
/**
 * The kernel test seam: whether the route accepts a guard that runs with the test-only source
 * opt-out. These guards run with it (no HAProxy sets x-capybara-src here); production has no seam
 * and refuses such a guard.
 */
const testSource = { accepted: true };
let config: KernelConfig;
const guards: Record<"paired" | "deviceOnly" | "sameDaemon" | "otherDeployment", string> = {
  paired: "",
  deviceOnly: "",
  sameDaemon: "",
  otherDeployment: "",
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
  const guard = async (name: string, extra: { probeSocket?: string; deploymentId?: string }) => {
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
      // Every test attests through these guards from one source (no x-capybara-src): the
      // default burst of 64 would refuse attest_rate partway through the file.
      limits: { attestBurst: 1_024 },
      allowMissingSourceForTests: true,
    });
    teardown.push(g.close);
    return `${tmp.dir}/${name}`;
  };
  guards.deviceOnly = await guard("g0", {});
  for (const [probe, engine] of [
    ["p1", i],
    ["p2", d],
  ] as const) {
    const p = await startEnginePeerProbe({
      ...OWNER,
      listen: `${tmp.dir}/${probe}`,
      engineSocket: engine.path,
      keyPath,
    });
    teardown.push(p.close);
  }
  guards.paired = await guard("g1", { probeSocket: `${tmp.dir}/p1` });
  guards.sameDaemon = await guard("g2", { probeSocket: `${tmp.dir}/p2` });
  guards.otherDeployment = await guard("g3", { deploymentId: OTHER_DEPLOYMENT });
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

function defaultInfoD(): Record<string, unknown> {
  return {
    ID: ID_D,
    SecurityOptions: ["name=apparmor", "name=seccomp,profile=builtin", "name=cgroupns"],
    CgroupVersion: "2",
    Runtimes: { runc: { path: "runc" }, runsc: { path: "/usr/local/bin/runsc" } },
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

/** A suspend through the existing dockerTransport over the production route. */
function suspendCall(
  opened: Awaited<ReturnType<typeof open>>,
  check: () => Promise<void> = async () => {},
) {
  const allocation = (n: number) => `01941f29-7c00-4000-8000-00000000000${n}`;
  const identity = {
    orgId: "org",
    deviceId: "d7",
    generation: allocation(1),
    provider: "device-docker",
    deploymentId: opened.route.deploymentId,
    engineId: opened.route.engineId,
    resourceId: CONTAINER,
    allocationId: allocation(4),
    role: "instance",
    fence: "9",
  };
  const profile = {
    identity,
    image: SANDBOX_IMAGE,
    runtime: opened.runtime,
    memory: 536870912,
    nanoCpus: 1_000_000_000,
    diskMb: 1024,
    workspace: { name: "cap-fs7", allocationId: allocation(2) },
    skills: { name: "cap-skills7", allocationId: allocation(5) },
    services: { name: "cap-services7", allocationId: allocation(6) },
    network: { name: "cap-net7", allocationId: allocation(3), resourceId: "cap-net7" },
  };
  const call: BoundDeviceCall<"suspend"> = {
    ...identity,
    instanceId: CONTAINER,
    generation: allocation(4),
    revision: "rev",
    holder: "holder",
    principal: { kind: "worker" },
    method: "suspend",
    signal: new AbortController().signal,
    parentDeadline: performance.now() + 30_000,
    point: DEVICE_PROVIDER_EXTENSION_POINT,
    check,
    dispose: () => {},
  };
  const labels = {
    owner: "kernel",
    device: "cap-device-d7",
    binding: identity.allocationId,
    role: "instance",
    generation: identity.generation,
    fence: "9",
  };
  d.reply = (r) =>
    r.method === "GET" && r.path === `/v1.44/containers/${CONTAINER}/json`
      ? jsonReply(200, { Id: CONTAINER, Config: { Labels: labels }, State: { Running: true } })
      : undefined;
  const transport = dockerTransport(opened.route, profile, call, { method: "suspend" }, "opaque");
  return withOrgScope("org", () =>
    transport.dispatch(call, { step: "suspend", localIds: ["opaque"] }),
  );
}

describe("the route's policy and identity checks", () => {
  it("dials nothing on a policy refusal: device-only without a live host.no-isolation grant", async () => {
    const before = relay.dials;
    await expectRefused(open(inProcess({ value: false })), "placement_refused");
    expect(relay.dials).toBe(before);
    expect(await row()).toBeUndefined();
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
    await seedRow({ mode: "paired" });
    relay.target(guards.deviceOnly);
    await expectRefused(suspendCall(await open(inProcess({ value: true }))), "mode_mismatch");
    expect(d.business()).toEqual([]);
    expect((await row())?.mode).toBe("paired");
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
    await expect(suspendCall(opened)).resolves.toEqual({ accepted: true });
    expect(d.business().map((r) => `${r.method} ${r.path}`)).toEqual([
      `GET /v1.44/containers/${CONTAINER}/json`,
      `POST /v1.44/containers/${CONTAINER}/pause`,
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
      // The live call check after the first send's post-send attest: the revocation lands.
      if (++calls === 2) {
        granted.value = false;
        throw new Error("grant revoked");
      }
    });
    await expect(revoked).rejects.toThrow("grant revoked");
    expect(d.business().map((r) => r.path)).toEqual([`/v1.44/containers/${CONTAINER}/json`]);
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

  it("requires runsc in device-only placement unless the config opts into runc", async () => {
    await seedRow({ mode: "device-only" });
    relay.target(guards.deviceOnly);
    d.info = { ...defaultInfoD(), Runtimes: { runc: { path: "runc" } } };
    const granted = { value: true };
    await expectRefused(suspendCall(await open(inProcess(granted))), "runsc_missing");
    await expect(suspendCall(await open(inProcess(granted, "runc")))).resolves.toEqual({
      accepted: true,
    });
  });

  it("refuses business work while a pinned image is missing, and admits only that image's pull", async () => {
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
  });

  it("admits a create only with a pinned digest and the forced runtime, and a start only after an inspect", async () => {
    await seedRow({});
    const signal = new AbortController().signal;
    const create = (image: string, runtime: string) =>
      wire(
        "POST",
        "/v1.44/containers/create",
        { name: CONTAINER },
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
      route.send(wire("POST", `/v1.44/containers/${CONTAINER}/start`), signal),
      "request_refused",
    );
    const again = await open(isolated);
    await again.route.attest(signal);
    expect(d.business().map((r) => r.path)).toEqual([
      "/v1.44/containers/create?name=cap-device-d7-g1",
    ]);
  });
});

describe("container lifecycle gates", () => {
  const create = () =>
    wire(
      "POST",
      "/v1.44/containers/create",
      { name: CONTAINER },
      profileCreate({ Runtime: "runsc", Mounts: undefined }),
    );
  const restart = () => wire("POST", `/v1.44/containers/${CONTAINER}/restart`);
  const unpause = () => wire("POST", `/v1.44/containers/${CONTAINER}/unpause`);
  const inspect = () => wire("GET", `/v1.44/containers/${CONTAINER}/json`);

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
      `/v1.44/containers/create?name=${CONTAINER}`,
      `/v1.44/containers/create?name=${CONTAINER}`,
      `/v1.44/containers/${CONTAINER}/json`,
      `/v1.44/containers/${CONTAINER}/restart`,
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
      `/v1.44/containers/${CONTAINER}/json`,
      `/v1.44/containers/${CONTAINER}/unpause`,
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

describe("enrollment", () => {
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
    relay.target(guards.deviceOnly);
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
    await seedRow({ mode: "paired" });
    relay.target(guards.deviceOnly);
    await expectRefused(
      open(inProcess({ value: true })).then((o) => suspendCall(o)),
      "mode_mismatch",
    );
    expect((await row())?.mode).toBe("paired");
    expect(await audits()).toEqual([]);
    expect(d.business()).toEqual([]);
  });

  it("re-enrolls by a human: only engine_tag, mode and generation change, no other row is touched", async () => {
    const seeded = await seedRow({ tag: "b".repeat(64), mode: "paired" });
    relay.target(guards.deviceOnly);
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
    // After the human re-enrollment the device-only placement works again.
    await expect(suspendCall(await open(inProcess({ value: true })))).resolves.toEqual({
      accepted: true,
    });
  });
});
