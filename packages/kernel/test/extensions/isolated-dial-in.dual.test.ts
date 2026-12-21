import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import {
  grantPackageRevision,
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { closeKernelApp, kernelAppHttp, kernelAppPort, startKernelApp } from "../../src/app.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ServiceEvents } from "../../src/device-access/service-events.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { CallbackQueue } from "../../src/dial-in/callback-limits.js";
import { DEVICE_CLOSE, DialInGateway } from "../../src/dial-in/gateway.js";
import {
  type ConnectedCallbacks,
  isolatedConnections,
} from "../../src/dial-in/isolated-connections.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { DialInRelay } from "../../src/dial-in/relay.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import * as authorization from "../../src/extensions/isolated/authorization.js";
import { IsolatedExtensionQuota, IsolatedLanes } from "../../src/extensions/isolated/lanes.js";
import { NodeBudgetReader } from "../../src/extensions/isolated/node-budget.js";
import { resolveUpstreamTarget } from "../../src/extensions/isolated/pg-upstream-target.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import type { RevisionIdentity } from "../../src/extensions/revision-grants.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { currentStore, TransactionHost } from "../../src/infra/database/transaction-host.js";
import { createLogger } from "../../src/log.js";
import { DEVICE_REPORT_TIMEOUT_MS, DeviceReports } from "../../src/sandbox/device-reports.js";
import { SandboxLeases } from "../../src/sandbox/leases.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { helloEnvelope } from "../helpers/dial-in-machine.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { accountsFor, legacyDbFor } from "../helpers/identity.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import {
  createOrg,
  enableExtensions,
  gate,
  observeFixtureGrants,
  PW,
  runConfig,
  waitFor,
} from "../helpers/runs.js";

vi.mock(import("../../src/db/extension-db.js"), async (original) => ({
  ...(await original()),
  assertExtensionSchemaOwner: async () => {},
  assertExtensionSession: async () => {},
}));
vi.mock("../../src/extensions/isolated/pg-upstream-target.js", { spy: true });
vi.mock("../../src/extensions/isolated/pg-multiplexer.js", () => ({
  PgLeaseLimitError: class extends Error {},
  startPgMultiplexer: async () => ({
    openLane: async () => ({
      socketPath: "/gate/.s.PGSQL.5432",
      lease: () => "test",
      close: async () => {},
    }),
    stats: () => ({}),
    close: async () => {},
  }),
}));
vi.mock("../../src/extensions/isolated/sandbox.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/sandbox.js")>()),
  sweepExtensionSandboxOrphans: async () => {},
  readNodeBudget: async () => ({
    budgetBytes: 2 ** 30,
    reservedBytes: 0,
    sandboxes: 0,
    maxSandboxes: 10,
    admits: { standard: true, stream: true, control: true },
  }),
  probeExtensionSandboxChecks: async () => ({ ok: true }),
  startExtensionSandbox: vi.fn(),
}));

const PROVIDER = "device-local";
let pgc: TestContainer;
let rdc: TestContainer;
let root: string;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let cli: Awaited<ReturnType<typeof openExtensionCli>>;
const apps: Awaited<ReturnType<typeof startKernelApp>>[] = [];
const children = new Set<ReturnType<typeof spawn>>();
let orgId: string;
let ownerId: string;
let revisionA: RevisionIdentity;
const appA = () => apps[0] as (typeof apps)[number];
const appB = () => apps[1] as (typeof apps)[number];

const reports = vi.spyOn(DeviceReports.prototype, "connected");
beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis()]);
  root = await mkdtemp(join(tmpdir(), "capybara-host-"));
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  const url = new URL(pgc.url);
  vi.mocked(resolveUpstreamTarget).mockResolvedValue({
    kind: "tcp",
    host: url.hostname,
    port: Number(url.port),
    tls: false,
  });
  vi.spyOn(NodeBudgetReader.prototype, "admits").mockReturnValue(true);
  // Only the test-owned packages run on local pipes: real child sessions, RPC, lanes, registry
  // and grants (as isolated-conversation-target.dual.test.ts).
  const preload = async () => {
    const worker = spawn(
      process.execPath,
      [
        "--conditions=@capybara-hq/source",
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../helpers/policy-child.ts", import.meta.url)),
      ],
      {
        stdio: ["pipe", "pipe", "pipe", "ipc"],
        env: {
          TARGET_FIXTURE_PRELOAD: "1",
          TSX_TSCONFIG_PATH: fileURLToPath(
            new URL("../../../../tsconfig.base.json", import.meta.url),
          ),
        },
      },
    );
    if (!worker.stdin || !worker.stdout || !worker.stderr) throw new Error("Missing child pipes");
    children.add(worker);
    await Promise.race([
      once(worker, "message"),
      once(worker, "exit").then(() => {
        throw Error("Child exited before readiness");
      }),
    ]);
    return worker;
  };
  const pool: Awaited<ReturnType<typeof preload>>[] = [];
  vi.mocked(startExtensionSandbox).mockImplementation(async (options) => {
    const worker = pool.pop() ?? (await preload());
    const ready = once(worker, "message");

    worker.send(options.packageRoot);
    await ready;
    if (!worker.stdin || !worker.stdout || !worker.stderr) throw Error("Missing pipes");
    const exited = new Promise<void>((resolve) =>
      worker.once("exit", () => {
        children.delete(worker);
        resolve();
      }),
    );
    return {
      input: worker.stdin,
      output: worker.stdout,
      stderr: worker.stderr,
      exited,
      close: async () => {
        worker.kill();
        await exited;
      },
    };
  });

  const source = (
    await readFile(
      new URL("../fixtures/plugins/isolated-device-provider/index.ts", import.meta.url),
      "utf8",
    )
  )
    .replace(
      "String(process.pid)",
      "String(globalThis.consentRevisions?.get(device.deviceId) ?? process.pid)",
    )
    .replace(
      "async onFrame(_id, frame) {",
      `async onFrame(_id, frame) {
    if(frame.consent)(globalThis.consentRevisions??=new Map()).set(_id,frame.consent.revision);
    if(frame.consent?.revision===91 && !globalThis.heldConsent){
      globalThis.heldConsent=true;
      process.send("consent-entered");
      await new Promise(resolve=>process.once("message",resolve));
    }`,
    );
  const bytes = await pluginTgz({
    manifest: { name: PROVIDER },
    extension: {
      manifest: {
        provides: ["device-provider@2"],
        permissions: { dialIn: { protocol: DEVICE_DIAL_IN_PROTOCOL } },
      } as never,
      entry: `const defineExtension = x=>x;\n${stripTypeScriptTypes(source.replace('sdk: "*"', 'sdk: "^0.1.0-rc.0"').replace("export default {", "export default defineExtension({").replace("} satisfies ExtensionManifest;", "});"))}`,
    },
  });
  await writeFile(join(root, "provider.tgz"), bytes);
  const config = runConfig(
    { pg: pgc.url, redis: rdc.url },
    {
      extensions: [join(root, "provider.tgz")],
      extensionPermissions: { autoApprove: false },
      extensionHost: {
        dir: join(root, "cache"),
        isolation: {
          engineUrl: "http://127.0.0.1:1",
          postgresSocket: join(root, "postgres"),
          socketDir: join(root, "sockets"),
          image: `sha256:${"0".repeat(64)}`,
        },
      },
    },
  );
  await registerTestExtensionNames([PROVIDER]);
  config.devices.maxPersonal = 24;
  config.db = await prepareRlsTestDb(config.db);
  const log = createLogger("error");
  cli = await openExtensionCli(config, log);
  revisionA = (await grantPackageRevision(cli.app as never, bytes, { host: "available" })).revision;
  for (const index of [0, 1]) {
    apps.push(
      await startKernelApp(
        {
          ...config,
          roles: index === 0 ? ["api", "worker"] : ["gateway"],
          extensionHost: { ...config.extensionHost, dir: join(root, `app-${index}`) },
        },
        { logger: log, env: {} },
        { signals: new EventEmitter() },
      ),
    );
  }
  pool.push(...(await Promise.all(Array.from({ length: 3 }, preload))));
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  orgId = await createOrg(await sessionOn(appA(), "owner"));
  await enableExtensions(raw, orgId, PROVIDER);
  // This one-shot sender does not replay unacknowledged events like the device.
  // Observe the fixture grant before a delayed poll can fence an in-flight ACK.
  await Promise.all(apps.map((app) => observeFixtureGrants({ app })));
});
const sockets = new Set<WebSocket>();
afterAll(async () => {
  for (const ws of sockets) ws.terminate();
  await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
  await cli?.close();
  for (const child of children) child.kill();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rdc?.stop(), rm(root, { recursive: true, force: true })]);
  vi.restoreAllMocks();
});
async function sessionOn(app: (typeof apps)[number], login: string) {
  const req = asUser(kernelAppHttp(app), cookieJar());
  const res = await req({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login, password: PW },
  });
  expect(res.statusCode).toBe(200);
  return req;
}

async function enroll() {
  const api = appA();
  const device = await withOrgScope(orgId, () =>
    api.get(TransactionHost).run(async () => {
      const { id: deviceId } = await api
        .get(DevicesService)
        .createDialIn(orgId, ownerId, PROVIDER, randomUUID());
      const issued = await api.get(DialInMachines).issue({
        orgId,
        deviceId,
        accountId: ownerId,
        name: "test",
        os: "linux",
        arch: "x64",
        programVersion: "0.1.0",
      });
      return { deviceId, ...issued };
    }),
  );
  return device;
}
async function open(device: Awaited<ReturnType<typeof enroll>>) {
  const ws = new WebSocket(`ws://127.0.0.1:${kernelAppPort(appB())}/device/connect`, {
    headers: {
      Authorization: `Bearer ${device.credential}`,
      "X-Capybara-Device-Protocol": DEVICE_DIAL_IN_PROTOCOL,
    },
  });
  sockets.add(ws);
  const closed = once(ws, "close").then(([code]) => code);
  await once(ws, "open");
  const consent = { epoch: randomUUID(), revision: 1, hostServices: true, outsideSandbox: true };
  const first = once(ws, "message").then(([data]) => JSON.parse(data.toString()));
  ws.send(
    JSON.stringify({
      ...helloEnvelope({ bootId: randomUUID(), programRunId: randomUUID() }),
      protocol: DEVICE_DIAL_IN_PROTOCOL,
      transport: { maxFrameBytes: 65536 },
      body: {
        roots: { workspace: "/w", skills: "/s", tmp: "/t" },
        sessionIsolation: false,
        consent,
      },
    }),
  );
  return { first, closed, ws, consent, ...device };
}
async function connect() {
  const { first, closed, ws, consent, ...device } = await open(await enroll());
  expect(await Promise.race([first, closed])).toMatchObject({
    type: "ready",
    machineId: device.machineId,
  });
  const stored = await withOrgScope(orgId, () =>
    db
      .selectFrom("devices")
      .select("report")
      .where("org_id", "=", orgId)
      .where("id", "=", device.deviceId)
      .executeTakeFirstOrThrow(),
  );
  expect(stored.report).toHaveProperty("revision");
  expect(await withOrgScope(orgId, () => appA().get(DialInRelay).online(device.deviceId))).toBe(
    true,
  );
  return { ws, closed, consent, ...device };
}
it("refuses an unbound report refresh", async () => {
  await expect(appB().get(DeviceReports).connected({})).rejects.toThrow("refused");
});
const burstSize = 48;
const sequences = Array.from({ length: burstSize }, (_, i) => i + 1);
async function burst(m: Machine, replayFirst = false) {
  const expected = replayFirst ? [...sequences.slice(1), 1] : sequences;
  const acks: number[] = [];
  const sent: number[] = [];

  let peak = 0;
  const done = gate();
  await withOrgScope(orgId, () =>
    db
      .insertInto("device_service_event_cursors")
      .values({
        org_id: orgId,
        device_id: m.deviceId,
        extension: "demo",
        service: "echo",
        delivered_seq: 0,
      })
      .execute(),
  );
  const send = (seq: number) =>
    m.ws.send(
      JSON.stringify({
        type: "event",
        body: { op: "service.event", name: "demo.echo", seq, body: "YQ==" },
      }),
    );
  const fill = () => {
    while (sent.length < burstSize && sent.length - acks.length < 15) {
      sent.push(sent.length + 1);
      peak = Math.max(peak, sent.length - acks.length);
      send(sent.length);
    }
  };
  m.ws.on("message", (raw) => {
    const f = JSON.parse(raw.toString());
    if (f.type !== "req") return;
    m.ws.send(JSON.stringify({ type: "res", id: f.id, body: { ok: true, result: null } }));
    if (f.body.op === "service.event.ack") {
      acks.push(f.body.seq);
      // Delivery is serial. A gap already fails the ordered ACK assertion below.
      if (f.body.seq !== expected[acks.length - 1] || acks.length === burstSize) done.open();
      else if (replayFirst && f.body.seq === burstSize && !acks.includes(1)) {
        // HostServiceEvents.resendProven: later ACKs prove the first send was handled.
        // Model the next resend tick on this same socket, only for the missing sequence.
        send(1);
      } else fill();
    }
  });
  fill();
  await Promise.race([m.closed, done.promise]);
  expect(acks).toEqual(expected);
  expect(acks).toHaveLength(burstSize);
  expect(m.ws.readyState).toBe(WebSocket.OPEN);
  expect(peak).toBe(15);
  const rows = await withOrgScope(orgId, () =>
    db
      .selectFrom("device_service_events")
      .select("seq")
      .where("org_id", "=", orgId)
      .where("device_id", "=", m.deviceId)
      .orderBy("seq")
      .execute(),
  );
  expect(rows.map((r) => Number(r.seq))).toEqual(sent);
}
it("commits a burst once and acknowledges every host event without stalling replies", async () => {
  const m = await connect();
  await burst(m);
  // An uncooperative producer fills all the replayable slots. The consent
  // arriving behind it must still be mirrored and passed to the provider.
  reports.mockClear();
  for (let seq = burstSize + 1; seq <= burstSize + 40; seq++)
    m.ws.send(
      JSON.stringify({
        type: "event",
        body: { op: "service.event", name: "demo.echo", seq, body: "YQ==" },
      }),
    );
  m.ws.send(
    JSON.stringify({
      type: "event",
      body: { type: "consent", consent: { ...m.consent, revision: 2, outsideSandbox: false } },
    }),
  );
  await waitFor(async () => reports.mock.calls.length > 0);
  await reports.mock.results[0]?.value;
  expect(
    await withOrgScope(orgId, () =>
      db
        .selectFrom("device_machines")
        .select("consent_revision")
        .where("org_id", "=", orgId)
        .where("id", "=", m.machineId)
        .executeTakeFirstOrThrow(),
    ),
  ).toMatchObject({ consent_revision: 2 });
  expect(m.ws.readyState).toBe(WebSocket.OPEN);
  m.ws.close();
  await m.closed;
});
it("recovers a committed event on the same socket after confirm crosses an epoch", async () => {
  const host = appB().get(ExtensionHost);
  // biome-ignore lint/complexity/useLiteralKeys: drive the gateway's real grant checks.
  const grants = host["isolatedGrants"];
  // biome-ignore lint/complexity/useLiteralKeys: observe the gateway's real poll.
  const epoch = host["grantEpoch"];
  const issue = vi.spyOn(grants, "issue");
  const m = await connect();
  const conn = connection(m.deviceId);
  await conn.handled;
  const issued = await Promise.all(issue.mock.results.map((r) => r.value));
  issue.mockRestore();
  const live = issued.find((g) => g && !g.signal.aborted);
  const callbacks = conn.isolated;
  if (!live?.confirm || !callbacks?.handler.onFrame)
    throw Error("Missing gateway grant or handler");
  const frames = vi.spyOn(callbacks.handler, "onFrame");
  const confirm = live.confirm.bind(live);
  const check = vi.spyOn(live, "confirm");
  const events = appB().get(ServiceEvents);
  const record = events.record.bind(events);
  const read = authorization.readIsolatedGrant;
  const reads = vi.spyOn(authorization, "readIsolatedGrant");
  const crossed = gate();
  const checking = gate();
  let during: string | undefined;
  let result: Promise<boolean> | undefined;
  const saved = vi.spyOn(events, "record").mockImplementationOnce(async (...args) => {
    const outcome = await record(...args);
    // Finish any previous periodic sweep before staging the next one.
    await grants.revalidate();
    check.mockImplementationOnce(async () => {
      reads.mockImplementationOnce(async (...params) => {
        checking.open();
        await crossed.promise;
        return read(...params);
      });
      const sweep = grants.revalidate();
      during = epoch.fresh();
      result = confirm();
      await sweep;
      return result;
    });
    return outcome;
  });
  try {
    const unrelated = await pluginTgz({ manifest: { name: "burst-fixture" }, extension: {} });
    const before = await epoch.refreshAfterCommit();
    const sent = burst(m, true);
    await Promise.race([checking.promise, sent, m.closed]);
    expect(result).toBeDefined();
    await grantPackageRevision(appA(), unrelated, { host: "available" });
    const after = await epoch.refreshAfterCommit();
    crossed.open();
    expect(before).toBeDefined();
    expect(during).toBe(before);
    expect(after).toBeDefined();
    expect(after).not.toEqual(before);
    await expect(result).resolves.toBe(false);
    await sent;
    await conn.callbackQueue?.drained();
    await expect(saved.mock.results[0]?.value).resolves.toBe("stored");
    await expect(frames.mock.results[0]?.value).rejects.toMatchObject({ code: "cancelled" });
    expect(live.signal.aborted).toBe(false);
    expect(saved.mock.calls.map(([, event]) => event.seq)).toEqual([...sequences, 1]);
    expect(m.ws.readyState).toBe(WebSocket.OPEN);
  } finally {
    crossed.open();
    saved.mockRestore();
    reads.mockRestore();
    check.mockRestore();
    frames.mockRestore();
    m.ws.close();
    await m.closed;
  }
});
it("closes an oversized callback before dispatch", async () => {
  const invoke = vi.spyOn(IsolatedLanes.prototype, "invoke");
  try {
    const m = await connect();
    m.ws.send(
      JSON.stringify({
        type: "event",
        body: { op: "service.event", name: "demo.echo", seq: 1, body: "A".repeat(65536) },
      }),
    );
    expect(await m.closed).toBe(1009);
    // A previous machine's close can still be draining when this hello arrives.
    const calls = () =>
      invoke.mock.calls.flatMap(([id, args], index) => {
        const request = Array.isArray(args) ? args[0] : undefined;
        return id.startsWith("device-provider.dialIn.") && request?.deviceId === m.deviceId
          ? [{ id, result: invoke.mock.results[index]?.value }]
          : [];
      });
    const close = await waitFor(async () =>
      calls().find((call) => call.id === "device-provider.dialIn.onClose"),
    );
    await expect(close.result).resolves.toMatchObject({ done: true });
    expect(calls().map(({ id }) => id)).toEqual([
      "device-provider.dialIn.onHello",
      "device-provider.dialIn.onClose",
    ]);
  } finally {
    invoke.mockRestore();
  }
});
function gateway() {
  return appB().get(DialInGateway);
}
function connection(id: string) {
  // biome-ignore lint/complexity/useLiteralKeys: observe the server queue without socket timing assumptions.
  const conn = [...gateway()["connections"]].find((c) => c.deviceId === id);
  if (!conn) throw new Error("Missing connection");
  return conn as unknown as {
    handled: Promise<void>;
    callbackQueue?: CallbackQueue;
    isolated?: ConnectedCallbacks;
    state: string;
    onFrame(text: string): Promise<void>;
  };
}
type Machine = Awaited<ReturnType<typeof connect>>;
function update(m: Machine, revision: number) {
  return JSON.stringify({
    type: "event",
    body: { type: "consent", consent: { ...m.consent, revision } },
  });
}
function stored(m: Machine) {
  return withOrgScope(orgId, () =>
    db
      .selectFrom("device_machines")
      .select("consent_revision")
      .where("org_id", "=", orgId)
      .where("id", "=", m.machineId)
      .executeTakeFirstOrThrow(),
  );
}
it("waits for welcome completion before dispatching isolated events", async () => {
  const m = await connect(),
    conn = connection(m.deviceId);
  await conn.handled;
  const finish = gate();
  let observed = false;
  const welcome = conn.handled;
  Object.defineProperty(conn, "handled", {
    configurable: true,
    get() {
      observed = true;
      return finish.promise;
    },
  });
  try {
    await conn.onFrame(update(m, 2));
    // Wait until the queue has actually awaited welcome or started delivery.
    await waitFor(async () => observed || (await stored(m)).consent_revision === 2);
    expect(observed).toBe(true);
    expect((await stored(m)).consent_revision).toBe(1);
  } finally {
    finish.open();
    Object.defineProperty(conn, "handled", { value: welcome, writable: true });
    await conn.callbackQueue?.drained();
  }
  expect((await stored(m)).consent_revision).toBe(2);
});
it("keeps a consent slot when another org fills the replica replay budget", async () => {
  const blocked = gate();
  const queues = Array.from(
    { length: 8 },
    () => new CallbackQueue(gateway().callbackBytes, () => blocked.promise, vi.fn()),
  );
  try {
    const m = await connect(),
      conn = connection(m.deviceId);
    await conn.handled;
    const chunk = "x".repeat(1024 * 1024);
    for (const q of queues) for (let n = 0; n < 10; n++) q.push(chunk, true);
    await conn.onFrame(update(m, 2));
    await conn.callbackQueue?.drained();
    expect((await stored(m)).consent_revision).toBe(2);
    expect(conn.state).toBe("holding");
  } finally {
    blocked.open();
    for (const q of queues) q.dispose();
    await Promise.all(queues.map((q) => q.drained()));
  }
});
it.each([true, false])(
  "pauses on failed grant rechecks until recovery or fence (recover=%s)",
  async (recover) => {
    const m = await connect(),
      conn = connection(m.deviceId);
    await conn.handled;
    // biome-ignore lint/complexity/useLiteralKeys: drive the actual epoch observer and its deadline independently.
    const grants = appB().get(ExtensionHost)["isolatedGrants"];
    // biome-ignore lint/complexity/useLiteralKeys: exercise the production settle callback.
    const epoch = appB().get(ExtensionHost)["grantEpoch"];
    const previous = await epoch.ensureFresh();
    if (!previous) throw Error("Expected confirmed epoch");
    let down = true,
      attempts = 0;
    const read = authorization.readIsolatedGrant;
    const spy = vi.spyOn(authorization, "readIsolatedGrant").mockImplementation(async (d, b) => {
      if (down && b.orgId === orgId && b.plugin === PROVIDER) {
        attempts++;
        throw new Error("temporary outage");
      }
      return read(d, b);
    });
    try {
      await grants.epochChanged();
      await waitFor(async () => attempts >= 2 || conn.state === "closed");
      expect(conn.state).toBe("holding");
      reports.mockClear();
      await conn.onFrame(
        JSON.stringify({
          type: "event",
          body: { op: "service.event", name: "demo.echo", seq: 1, body: "YQ==" },
        }),
      );
      expect(conn.callbackQueue?.frames).toBe(0);
      for (const n of [2, 3, 4]) await conn.onFrame(update(m, n));
      expect(conn.callbackQueue?.frames).toBe(1);
      expect((await stored(m)).consent_revision).toBe(1);
      if (recover) {
        down = false;
        await conn.callbackQueue?.drained();
        expect((await stored(m)).consent_revision).toBe(4);
        expect(reports).toHaveBeenCalledTimes(1);
        expect(conn.state).toBe("holding");
      } else {
        const settle = vi.spyOn(grants, "fenceStale");
        try {
          // biome-ignore lint/complexity/useLiteralKeys: invoke the timer callback without waiting for a wall clock deadline.
          epoch["options"].onSettleDeadline(previous);
          expect(settle).toHaveBeenCalledWith(previous);
        } finally {
          settle.mockRestore();
        }
        expect(await m.closed).toBe(1013);
        expect((await stored(m)).consent_revision).toBe(1);
      }
    } finally {
      down = false;
      spy.mockRestore();
    }
  },
);
it("redelivers interrupted in-flight consent after a failed recheck", async () => {
  const m = await connect(),
    conn = connection(m.deviceId);
  await conn.handled;
  reports.mockClear();
  // biome-ignore lint/complexity/useLiteralKeys: trigger a real recheck while the pipe child is in onFrame.
  const grants = appB().get(ExtensionHost)["isolatedGrants"];
  const entered = gate();
  let resume = () => {};
  const callbacks = conn.isolated as { resume(): Promise<void> };
  const resumed = vi.spyOn(callbacks, "resume");
  const record = vi.spyOn(gateway().consents, "record");
  for (const worker of children)
    worker.once("message", (msg) => {
      if (msg === "consent-entered") {
        resume = () => {
          if (worker.connected) worker.send("continue");
        };
        entered.open();
      }
    });
  const read = authorization.readIsolatedGrant;
  let down = false;
  const spy = vi.spyOn(authorization, "readIsolatedGrant").mockImplementation(async (d, b) => {
    if (down && b.orgId === orgId && b.plugin === PROVIDER) throw new Error("temporary outage");
    return read(d, b);
  });
  try {
    await conn.onFrame(update(m, 91));
    expect(await Promise.race([entered.promise.then(() => true), m.closed])).toBe(true);
    down = true;
    await grants.epochChanged();
    resume();
    await waitFor(async () => conn.state === "closed" || resumed.mock.calls.length >= 2);
    down = false;
    await conn.callbackQueue?.drained();
    expect(conn.state).toBe("holding");
    expect(reports).toHaveBeenCalledTimes(1);
    await reports.mock.results[0]?.value;
    expect((await stored(m)).consent_revision).toBe(91);
    expect(record).toHaveBeenCalledTimes(1);
    expect(await gateway().redis.get(`capk:device-rate:report:${m.deviceId}`)).toBe("1");
  } finally {
    down = false;
    spy.mockRestore();
    resumed.mockRestore();
    record.mockRestore();
    resume();
  }
});
it("reconfirms outside the transaction on an epoch crossing under the writer lock", async () => {
  const m = await connect(),
    conn = connection(m.deviceId);
  await conn.handled;
  reports.mockClear();
  // biome-ignore lint/complexity/useLiteralKeys: model one different current epoch under the lock.
  const epoch = appB().get(ExtensionHost)["grantEpoch"];
  let crossing: ReturnType<typeof currentStore>;
  const actual = epoch.fresh.bind(epoch);
  const fresh = vi
    .spyOn(epoch, "fresh")
    .mockImplementation(() => (crossing && currentStore() === crossing ? "crossed" : actual()));
  const lock = PermissionCeilingWrites.prototype.lock;
  let attempts = 0;
  const locks = vi
    .spyOn(PermissionCeilingWrites.prototype, "lock")
    .mockImplementation(async function (this: PermissionCeilingWrites, subject, level) {
      await lock.call(this, subject, level);
      if (reports.mock.calls.length && subject.deviceId === m.deviceId && ++attempts === 1)
        crossing = currentStore();
    });
  try {
    await conn.onFrame(update(m, 2));
    await conn.callbackQueue?.drained();
    expect(attempts).toBe(2);
    expect(conn.state).toBe("holding");
    expect(reports).toHaveBeenCalledTimes(1);
    await reports.mock.results[0]?.value;
  } finally {
    locks.mockRestore();
    fresh.mockRestore();
  }
});
it.each([false, true])(
  "publishes ready during writer intent and retains the stored report (existing=%s)",
  async (existing) => {
    const device = await enroll();
    const { deviceId } = device;
    const api = appA();
    const old = existing
      ? {
          revision: "previous",
          description: { en: "persisted" },
          home: "/previous",
          limits: [],
          reset: false,
        }
      : null;
    if (old)
      await withOrgScope(orgId, () =>
        db
          .updateTable("devices")
          .set({ report: JSON.stringify(old) })
          .where("org_id", "=", orgId)
          .where("id", "=", deviceId)
          .execute(),
      );
    const leases = appB().get(SandboxLeases);
    const command = await leases.tryShared(deviceId, 1);
    if (!command) throw Error("missing command lease");
    const stop = new AbortController();
    const intent = gate();
    const exclusive = leases.tryExclusive.bind(leases);
    const acquire = vi.spyOn(leases, "tryExclusive").mockImplementation(async (id, options) => {
      const lease = await exclusive(id, options);
      if (id === deviceId && options?.intent && !lease) intent.open();
      return lease;
    });
    const writer = leases.acquireExclusive(deviceId, stop.signal, undefined, { intent: true });
    const calls = vi.spyOn(IsolatedLanes.prototype, "invoke");
    const reads = () => calls.mock.calls.filter(([id]) => id === "device-provider.report");
    const publish = vi.spyOn(PermissionCeilingWrites.prototype, "publishLocked");
    const changes = () =>
      publish.mock.calls.filter(
        ([subject, level]) => subject.deviceId === deviceId && level === "device",
      );
    const view = () =>
      withOrgScope(orgId, () => api.get(DevicesService).get(orgId, ownerId, deviceId));
    const admission = () =>
      withOrgScope(orgId, () => api.get(PermissionFacts).readDevice(orgId, deviceId));
    let released = false;
    let finished = false;
    let machine: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await intent.promise;
      const m = await open(device);
      machine = m;
      expect(await Promise.race([m.first, m.closed])).toMatchObject({
        type: "ready",
        machineId: m.machineId,
      });
      const conn = connection(deviceId);
      await command.release();
      released = true;
      const held = await writer;
      expect(conn.state).toBe("holding");
      expect(reads()).toHaveLength(0);
      await conn.handled;
      const initial = await view();
      expect(initial.online).toBe(true);
      expect(initial.report).toEqual(old);
      expect((await admission()).description).toBe(old?.description.en ?? null);
      const before = changes().length;
      await held.release();
      finished = true;
      await conn.callbackQueue?.drained();
      expect(conn.state).toBe("holding");
      expect(reads()).toHaveLength(1);
      const current = await view();
      expect(current.online).toBe(true);
      expect(current.report?.description.en).toBe(deviceId);
      expect(current.report?.revision).not.toBe("previous");
      expect((await admission()).description).toBe(deviceId);
      // The first report establishes a baseline. Changing an existing revision publishes once.
      expect(changes().length - before).toBe(existing ? 1 : 0);
    } finally {
      if (machine) {
        machine.ws.close();
        await machine.closed;
      }
      stop.abort();
      if (!released) await command.release();
      if (!finished)
        await writer.then(
          (l) => l.release(),
          () => {},
        );
      acquire.mockRestore();
      calls.mockRestore();
      publish.mockRestore();
    }
  },
);
it("waits through writer intent and a full report lifetime, then refreshes only the newest consent", async () => {
  const m = await connect(),
    conn = connection(m.deviceId);
  await conn.handled;
  const leases = appB().get(SandboxLeases);
  const command = await leases.tryShared(m.deviceId, 1);
  if (!command) throw Error("missing long command lease");
  const stop = new AbortController();
  const intent = gate(),
    blocked = gate(),
    expired = gate();
  const exclusive = leases.tryExclusive.bind(leases);
  const acquire = vi.spyOn(leases, "tryExclusive").mockImplementation(async (id, options) => {
    const result = await exclusive(id, options);
    if (id === m.deviceId && options?.intent && !result) intent.open();
    return result;
  });
  const writer = leases.acquireExclusive(m.deviceId, stop.signal, undefined, { intent: true });
  const shared = leases.tryShared.bind(leases);
  let waitingSince: number | undefined;
  const poll = vi.spyOn(leases, "tryShared").mockImplementation(async (id, cap, token) => {
    const result = await shared(id, cap, token);
    if (id === m.deviceId && !result) {
      waitingSince ??= performance.now();
      blocked.open();
      if (
        reports.mock.calls.length >= 2 &&
        performance.now() - waitingSince >= DEVICE_REPORT_TIMEOUT_MS
      )
        expired.open();
    }
    return result;
  });
  const invoke = vi.spyOn(IsolatedLanes.prototype, "invoke");
  const reads = () => invoke.mock.calls.filter(([id]) => id === "device-provider.report");
  const record = vi.spyOn(gateway().consents, "record");
  let released = false;
  let finished = false;
  reports.mockClear();
  try {
    await intent.promise;
    await conn.onFrame(update(m, 2));
    await blocked.promise;
    await command.release();
    released = true;
    const held = await writer;
    expect(await Promise.race([expired.promise.then(() => true), m.closed])).toBe(true);
    expect(conn.state).toBe("holding");
    expect(reads()).toHaveLength(0);
    expect(reports.mock.calls.length).toBeGreaterThanOrEqual(2);
    await conn.onFrame(update(m, 3));
    await conn.onFrame(update(m, 4));
    await held.release();
    finished = true;
    await conn.callbackQueue?.drained();
    expect(conn.state).toBe("holding");
    expect((await stored(m)).consent_revision).toBe(4);
    expect(reads()).toHaveLength(1);
    const row = await withOrgScope(orgId, () =>
      db
        .selectFrom("devices")
        .select("report")
        .where("org_id", "=", orgId)
        .where("id", "=", m.deviceId)
        .executeTakeFirstOrThrow(),
    );
    expect(row.report).toMatchObject({ revision: "4" });
    expect(record.mock.calls.map(([, consent]) => consent.revision)).toEqual([2, 4]);
    expect(await gateway().redis.get(`capk:device-rate:report:${m.deviceId}`)).toBe("2");
  } finally {
    stop.abort();
    if (!released) await command.release();
    if (!finished)
      await writer.then(
        (l) => l.release(),
        () => {},
      );
    acquire.mockRestore();
    poll.mockRestore();
    invoke.mockRestore();
    record.mockRestore();
  }
});
it("refreshes consent with every ordinary command lease occupied", async () => {
  const m = await connect(),
    conn = connection(m.deviceId);
  await conn.handled;
  const leases = appB().get(SandboxLeases);
  const cap = appB().get(KernelConfigService).get().sandbox.maxConcurrentCommands;
  const held = [];
  try {
    for (let n = 0; n < cap; n++) {
      const lease = await leases.tryShared(m.deviceId, cap);
      if (!lease) throw new Error("expected command slot");
      held.push(lease);
    }
    expect(await leases.tryShared(m.deviceId, cap)).toBeFalsy();
    reports.mockClear();
    await conn.onFrame(update(m, 2));
    await conn.callbackQueue?.drained();
    expect(conn.state).toBe("holding");
    expect(reports).toHaveBeenCalledTimes(1);
    await reports.mock.results[0]?.value;
    expect((await stored(m)).consent_revision).toBe(2);
  } finally {
    for (const lease of held) await lease.release();
  }
});
it.each(["refresh", "unbound", "quota", "confirm"])(
  "closes on a lost consent callback (%s)",
  async (kind) => {
    const m = await connect(),
      conn = connection(m.deviceId);
    await conn.handled;
    if (kind === "refresh") reports.mockRejectedValueOnce(new Error("busy"));
    else if (kind === "unbound") delete conn.isolated;
    const quota = vi.spyOn(IsolatedExtensionQuota.prototype, "servingCallback");
    const check = vi.spyOn(gateway().handlers, "forDevice");
    if (kind === "quota")
      quota.mockImplementationOnce(() => {
        throw new Error("capacity");
      });
    if (kind === "confirm") {
      const serving = await withOrgScope(orgId, () => gateway().handlers.forDevice(m.deviceId));
      check.mockResolvedValueOnce(serving).mockResolvedValueOnce({ unavailable: "off" } as never);
    }
    try {
      await withOrgScope(orgId, () => conn.onFrame(update(m, 2)));
      await conn.callbackQueue?.drained();
      expect(conn.state).toBe("closed");
      expect(await m.closed).toBe(1013);
    } finally {
      quota.mockRestore();
      check.mockRestore();
    }
  },
);
it.each([false, true])(
  "refuses direct callbacks and publishes nothing when confirmation fails before ready (writer=%s)",
  async (writer) => {
    const device = await enroll();
    const serving = await withOrgScope(orgId, () => gateway().handlers.forDevice(device.deviceId));
    if ("unavailable" in serving) throw new Error("missing provider");
    for (const h of [serving.handler, Object.getPrototypeOf(serving.handler)]) {
      for (const method of ["onHello", "onFrame", "onClose"])
        await expect(Promise.resolve().then(() => h[method]())).rejects.toMatchObject({
          code: "refused",
        });
    }
    const bind = isolatedConnections.get(serving.handler);
    if (!bind) throw new Error("missing adapter");
    const lease = writer ? await appB().get(SandboxLeases).tryExclusive(device.deviceId) : null;
    if (writer && !lease) throw Error("missing exclusive lease");
    const publish = vi.spyOn(gateway().redis, "set");
    const confirm = vi.fn(async () => false);
    isolatedConnections.set(serving.handler, async (socket) => ({
      ...(await bind(socket)),
      confirm,
    }));
    try {
      const m = await open(device);
      expect(await Promise.race([m.first, m.closed])).toBe(1011);
      expect(confirm).toHaveBeenCalled();
      expect(
        publish.mock.calls.some(
          (args) =>
            String(args[1]).includes(device.machineId) && String(args[1]).includes("maxFrameBytes"),
        ),
      ).toBe(false);
    } finally {
      isolatedConnections.set(serving.handler, bind);
      publish.mockRestore();
      await lease?.release();
    }
  },
);
it.each(["read", "store"])(
  "discards a report when a successor takes the lease during %s",
  async (stage) => {
    const m = await connect(),
      conn = connection(m.deviceId);
    await conn.handled;
    const key = deviceLeaseKey(m.deviceId),
      redis = gateway().redis;
    const before = () =>
      withOrgScope(orgId, () =>
        db
          .selectFrom("devices")
          .select("report_at")
          .where("org_id", "=", orgId)
          .where("id", "=", m.deviceId)
          .executeTakeFirstOrThrow(),
      );
    const initial = await before();
    reports.mockClear();
    const invoke = IsolatedLanes.prototype.invoke;
    const successor = randomUUID();
    const lock = PermissionCeilingWrites.prototype.lock;
    const locks = vi
      .spyOn(PermissionCeilingWrites.prototype, "lock")
      .mockImplementation(async function (this: PermissionCeilingWrites, subject, level) {
        await lock.call(this, subject, level);
        if (stage === "store" && reports.mock.calls.length && subject.deviceId === m.deviceId)
          await redis.set(key, successor, "PX", 30000);
      });
    const spy = vi.spyOn(IsolatedLanes.prototype, "invoke").mockImplementation(async function (
      this: IsolatedLanes,
      id,
      args,
      scope,
    ) {
      const result = await invoke.call(this, id, args, scope);
      if (stage === "read" && id === "device-provider.report")
        await redis.set(key, successor, "PX", 30000);
      return result;
    });
    try {
      await conn.onFrame(update(m, 2));
      await conn.callbackQueue?.drained();
      expect(await redis.get(key)).toBe(successor);
      await expect(reports.mock.results[0]?.value).rejects.toBeDefined();
      expect(await before()).toEqual(initial);
    } finally {
      locks.mockRestore();
      spy.mockRestore();
    }
  },
);
it("fences an idle socket when its grant epoch expires", async () => {
  const m = await connect();
  await raw.connection().execute(async (conn) => {
    await sql`BEGIN`.execute(conn);
    try {
      await sql`LOCK TABLE capybara.extension_grant_epoch IN ACCESS EXCLUSIVE MODE`.execute(conn);
      expect(await m.closed).toBe(1013);
    } finally {
      await sql`ROLLBACK`.execute(conn);
    }
  });
  // biome-ignore lint/complexity/useLiteralKeys: restore the epoch after the outage.
  await appB().get(ExtensionHost)["grantEpoch"].refreshAfterCommit();
});
it("keeps the gateway on unrelated grants and fences a live connection on revocation", async () => {
  reports.mockClear();
  const m = await connect();
  expect(reports).toHaveBeenCalledTimes(1);
  await expect(
    appB()
      .get(DeviceReports)
      .connected(reports.mock.calls[0]?.[0] ?? {}),
  ).rejects.toThrow("refused");
  reports.mockClear();
  await grantPackageRevision(
    appA(),
    await pluginTgz({ manifest: { name: "unrelated-fixture" }, extension: {} }),
    { host: "available" },
  );
  // biome-ignore lint/complexity/useLiteralKeys: observe the unrelated commit on the gateway.
  await appB().get(ExtensionHost)["grantEpoch"].refreshAfterCommit();
  m.ws.send(
    JSON.stringify({
      type: "event",
      body: { type: "consent", consent: { ...m.consent, revision: 2 } },
    }),
  );
  await waitFor(async () => reports.mock.calls.length >= 1);
  expect(reports).toHaveBeenCalledTimes(1);
  await reports.mock.results[0]?.value;
  expect(m.ws.readyState).toBe(WebSocket.OPEN);
  const reportAt = async () =>
    withOrgScope(orgId, () =>
      db
        .selectFrom("devices")
        .select("report_at")
        .where("org_id", "=", orgId)
        .where("id", "=", m.deviceId)
        .executeTakeFirstOrThrow(),
    );
  const before = await reportAt();
  const arrived = gate();
  const release = gate();
  const invoke = IsolatedLanes.prototype.invoke;
  const blocked = vi.spyOn(IsolatedLanes.prototype, "invoke").mockImplementation(async function (
    this: IsolatedLanes,
    id,
    args,
    scope,
  ) {
    const value = await invoke.call(this, id, args, scope);
    if (id === "device-provider.report") {
      arrived.open();
      await release.promise;
    }
    return value;
  });
  try {
    m.ws.send(
      JSON.stringify({
        type: "event",
        body: { type: "consent", consent: { ...m.consent, revision: 3, outsideSandbox: false } },
      }),
    );
    await arrived.promise;
    const late = expect(reports.mock.results[1]?.value).rejects.toBeDefined();
    await asPlatform("revoke the connected revision", () =>
      appA().get(ExtensionRevocations).revoke(revisionA, { accountId: null }),
    );
    // A revision withdrawal does not necessarily switch off the provider. Only an
    // actual switch-off may send 4004 and owe destructive stops.
    const code = await m.closed;
    release.open();
    await late;
    expect([1013, DEVICE_CLOSE.providerOff]).toContain(code);
    expect(await reportAt()).toEqual(before);
  } finally {
    release.open();
    blocked.mockRestore();
  }
});
