import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  configJsonSchema,
  DEVICE_PROVIDER_EXTENSION_POINT,
  type DeviceProvider,
  deviceExecTag,
  type ExtensionManifest,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import {
  type FakeE2BServer,
  prepareRlsTestDb,
  startFakeE2B,
  startTestPostgres,
  startTestRedis,
} from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createKv } from "../../src/ctx/kv.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { CloudCredentials } from "../../src/erasure/cloud-credentials.js";
import { CloudKeys } from "../../src/erasure/cloud-keys.js";
import { CloudSchedule } from "../../src/erasure/cloud-schedule.js";
import { E2bCreateReconcile } from "../../src/erasure/e2b-create-reconcile.js";
import { E2bInventoryHost } from "../../src/erasure/e2b-inventory.js";
import {
  type DeviceHostMethod,
  invokeDeviceMethod,
} from "../../src/extensions/isolated/codecs/device-arguments.js";
import { CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { IsolatedExtensionQuota } from "../../src/extensions/isolated/lanes.js";
import { resolveUpstreamTarget } from "../../src/extensions/isolated/pg-upstream-target.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import {
  type GrantSurface,
  leaseStateOf,
  type PermissionLease,
  RevisionLeases,
} from "../../src/extensions/revocation-leases.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import * as metrics from "../../src/infra/metrics/kernel-metrics.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { E2bCreateIntents, E2bCreateLock, E2bRouteLock } from "../../src/sandbox/e2b-create.js";
import { E2bMarkerLock, E2bMarkers } from "../../src/sandbox/e2b-markers.js";
import { AGENT_DIGEST } from "../../src/sandbox/provider-transports/e2b-agent.js";
import {
  E2bEndpoint,
  E2bEndpointError,
  e2bEndpointDigest,
} from "../../src/sandbox/provider-transports/e2b-endpoint.js";
import { databaseHandles } from "../helpers/database.js";

// Test-owned child packages use private pipes. The revision, registration, broker,
// guarded sender, isolated RPC and both kernels' database connections are real.
vi.mock("../../src/extensions/isolated/pg-upstream-target.js", { spy: true });
vi.mock(import("../../src/db/extension-db.js"), async (original) => ({
  ...(await original()),
  assertExtensionSchemaOwner: async () => {},
  assertExtensionSession: async () => {},
}));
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

import { mintStreamBinding } from "../../src/sandbox/stream-binding.js";
import { testEngineBackend } from "../helpers/engine-backend.js";
import { FakeAgentServices } from "../helpers/fake-agent-services.js";

const services = new FakeAgentServices();
const serviceFrames: { verb: string; incarnation: unknown }[] = [];
let requestHeldWriter = false;
const API = "https://api.e2b.invalid";
const DOMAIN = "e2b.invalid";
const TEMPLATE = "capybara-v2";
const SECRET = Buffer.alloc(32, 3);
const DEPLOYMENT = randomUUID();
const ring = createKeyring(Buffer.alloc(32, 9), []);

const org = "one",
  deviceId = randomUUID(),
  name = `cap-device-${deviceId}`;
const limits = { cpu: 1, memoryMb: 512, diskMb: 512, maxCommandSeconds: 60 };
const rules = { writeRoots: "instance", publicNetwork: "open", privateHosts: [] };
const logs: string[] = [],
  pipes: Buffer[][] = [],
  errors: string[] = [],
  attributes: unknown[] = [],
  verbs: string[] = [];
const log = createLogger("debug", { write: (line) => logs.push(line) });
let redisContainer: Awaited<ReturnType<typeof startTestRedis>>;
let redis: Redis;
let queue: Queue;
let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  pool: ReturnType<typeof createDb>,
  fake: FakeE2BServer,
  root: string,
  runtimeUrl: string;
const close: Array<() => Promise<void>> = [];
let fault: ((url: URL, signal: AbortSignal) => Promise<void>) | undefined;
let committed: Buffer | undefined;
const admin = randomUUID();
let token = "";
const sent = new Map<number, Buffer[]>();
function capture(pid?: number) {
  const pipe = new PassThrough();
  const chunks: Buffer[] = [];
  pipes.push(chunks);
  if (pid) sent.set(pid, chunks);
  pipe.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
  return pipe;
}
const fixtureSource = `
import { z } from "${import.meta.resolve("zod")}";
const field = (v) => v.meta({ platformOnly: true });
export default {
  name: "device-e2b", version: "1.0.0", sdk: "*", permissions: {},
  provides: ["device-provider@2"],
  config: {
    deployment: z.object({
      apiKey: z.string().meta({ platformOnly: true, secret: true }),
      apiUrl: field(z.string()),
      domain: field(z.string()),
      template: field(z.string()),
      timeoutSeconds: field(z.number().int()),
      domainAllowlist: field(z.boolean()),
    }),
  },
  setup(ctx) {
    ctx.provide("device-provider@2", {
      transport: "e2b",
      declarations: {
        owner: false, outsideSandbox: false, privateHosts: false,
        egressAllowlist: true, hostServices: false,
      },
    });
  },
};
`;
beforeAll(async () => {
  redisContainer = await startTestRedis();
  redis = new Redis(redisContainer.url);
  queue = new Queue(MAINTENANCE_QUEUE_NAME, { connection: { url: redisContainer.url } });
  await createKv(redis, "device-e2b").set("scan-control", "present", { ttlSeconds: 600 });
  [pg, fake] = await Promise.all([
    startTestPostgres(),
    startFakeE2B({
      templates: [TEMPLATE],
      supervisor: async (args: string[], input: Buffer) => {
        const body = JSON.parse(input.subarray(4).toString());
        if (
          body.agentDigest !== AGENT_DIGEST ||
          body.v !== 2 ||
          input.readUInt32BE() !== input.length - 4
        )
          throw new Error("bad frame");
        verbs.push(args[0] as string);
        if (args[0]?.startsWith("service.")) {
          serviceFrames.push({ verb: args[0], incarnation: body.incarnation });
          if (args[0] === "service.send" && services.relays.get(args[1] ?? "")?.request) {
            const r =
              await sql`SELECT writer FROM capybara.device_e2b_network WHERE writer IS NOT NULL`.execute(
                pool,
              );
            requestHeldWriter ||= r.rows.length > 0;
          }
        }
        if (args[0] === "file.commit") {
          const vm = [...fake.sandboxes.values()][0];
          if (!vm || !args[1] || !/^[a-f0-9-]{36}$/.test(args[1]) || body.target !== "/workspace/a")
            throw Error("Bad staging");
          committed = await readFile(join(vm.root, "var/lib/capybara/root/staging", args[1]));
        }
        const start = { accepted: true, startedAt: new Date().toISOString() };
        const replies: Record<string, unknown> = {
          settle: { incarnation: "one", swept: 0 },
          harden: { hardened: true, incarnation: "one" },
          version: { contract: 2, treeSha256: AGENT_DIGEST },
          exec: start,
          "background.start": start,
          tail: {
            chunks: [{ stream: "stdout", text: "ok" }],
            done: true,
            next: 2,
            truncated: false,
          },
          status: { exitCode: 0, state: "exited" },
          "file.commit": {},
          "file.read": { bytes: committed?.toString("base64") ?? null, truncated: false },
          "file.stat": { isDir: false, size: committed?.length },
          kill: { killed: [], stopped: args.slice(1) },
          "kill.all": { matched: 0, remaining: 0 },
        };
        const value =
          args[0]?.startsWith("service.") ||
          args[0] === "kill.all" ||
          args[0] === "kill" ||
          args[0] === "settle"
            ? (services.run(args[0], args[1] ?? "", body) ?? replies[args[0]])
            : replies[args[0] as string];
        if (!value) throw new Error("bad verb");
        const data = Buffer.from(JSON.stringify({ ok: true, t: "result", value }));
        const header = Buffer.alloc(4);
        header.writeUInt32BE(data.length);
        return Buffer.concat([header, data]);
      },
    }),
  ]);
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(pg.url, 8);
  const config = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: pg.url, rls: "enforce" }),
  );

  runtimeUrl = config.url;

  await sql`INSERT INTO capybara.accounts(id,display_name,status,is_super_admin) VALUES (${admin},'Admin','active',true)`.execute(
    pool,
  );
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES (${org},'one','One')`.execute(pool);
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider) VALUES (${deviceId},${org},'personal',${admin},'device-e2b')`.execute(
    pool,
  );
  const url = new URL(pg.url);
  vi.mocked(resolveUpstreamTarget).mockResolvedValue({
    kind: "tcp",
    host: url.hostname,
    port: Number(url.port),
    tls: false,
  });
  root = await mkdtemp(join(tmpdir(), "e2b-child-"));
  await writeFile(join(root, "index.mjs"), fixtureSource);
  vi.mocked(startExtensionSandbox).mockImplementation(async ({ packageRoot }) => {
    const worker = spawn(
      process.execPath,
      [
        "--conditions=@capybara-hq/source",
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../helpers/policy-child.ts", import.meta.url)),
      ],
      {
        cwd: packageRoot,
        stdio: ["pipe", "pipe", "pipe", "ipc"],
        env: {
          TSX_TSCONFIG_PATH: fileURLToPath(
            new URL("../../../../tsconfig.base.json", import.meta.url),
          ),
        },
      },
    );
    if (!worker.stdin || !worker.stdout || !worker.stderr) throw Error("Missing pipes");
    const input = capture(worker.pid);
    input.pipe(worker.stdin);
    const output = worker.stdout.pipe(capture());
    const exited = once(worker, "exit").then(() => {});
    await Promise.race([
      once(worker, "message"),
      exited.then(() => {
        throw Error("Child exited before setup");
      }),
    ]);
    return {
      input,
      output,
      stderr: worker.stderr,
      exited,
      close: async () => {
        worker.kill();
        await exited;
      },
    };
  });
});
afterAll(async () => {
  for (const dispose of close.reverse()) await dispose();
  await fake?.close();
  await pool?.destroy();
  await pg?.stop();
  await queue?.close();
  redis?.disconnect();
  await redisContainer?.stop();
  if (root) await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});
async function replica(engine = true) {
  const runtime = createDb(runtimeUrl, 4, undefined, { rls: "enforce" });
  close.push(() => runtime.destroy());
  const h = databaseHandles(runtime, log);
  const keys = new CloudKeys(h.db, ring, h.txHost);
  const credentials = new CloudCredentials(h.db, h.txHost, keys);
  const settings = {
    get: () => ({ devices: { e2b: { markerSecret: SECRET.toString("base64") } } }),
  };
  const markers = new E2bMarkers(
    settings as unknown as KernelConfigService,
    h.db,
    h.txHost,
    new E2bMarkerLock(h.xactLock, h.txHost),
  );
  // The fake speaks plain http on loopback: the endpoint's https origin is mapped onto it.
  const endpoint = new E2bEndpoint({
    config: async () => ({ apiUrl: API, domain: DOMAIN }),
    net: {
      fetch: async (url, init) => {
        const target = new URL(String(url));
        const sb = target.hostname.match(/^49983-([a-z0-9]+)\./)?.[1];

        await fault?.(target, init?.signal as AbortSignal);
        if (!sb && target.origin !== API) throw Error("Unexpected destination");
        return sb
          ? fetch(fake.url + target.pathname + target.search, {
              ...init,
              headers: { ...init?.headers, "e2b-sandbox-id": sb },
            })
          : fetch(fake.url + target.pathname + target.search, init);
      },
    },
  });
  const outbox = new OutboxService(h.txHost, h.db, async () => {});
  const intents = new E2bCreateIntents(
    h.db,
    h.txHost,
    credentials,
    markers,
    outbox,
    new E2bCreateLock(h.xactLock, h.txHost),
    new E2bRouteLock(h.xactLock, h.txHost),
  );

  const fixture = (await import(join(root, "index.mjs"))).default as ExtensionManifest;
  const schema = fixture.config?.deployment;
  if (!schema) throw Error("Missing config");
  const effective = async () => ({
    ok: true,
    config: {
      apiKey: fake.apiKey,
      apiUrl: API,
      domain: DOMAIN,
      template: TEMPLATE,
      timeoutSeconds: 300,
      domainAllowlist: false,
    },
  });
  const controller = new AbortController();
  // The epoch and grant read are controlled, the permission lease fences live calls.
  const key = "provides:device-provider@2";
  const grant: GrantSurface = {
    keys: [key],
    generation: 1,
    disabledKeys: [],
    retiredKeys: [],
    realms: {},
    retiredForcing: {},
    state: "approved",
  };
  const leases = new RevisionLeases({
    epochs: {
      start() {},
      fresh: () => String(grant.generation),
      ensureFresh: async () => String(grant.generation),
    },
    read: async (ids) => new Map(ids.map((id) => [id, leaseStateOf(grant)])),
    onUnload() {},
    onRestored() {},
  });
  const lease = leases.open({ plugin: fixture.name, sha256: "e".repeat(64), inProcess: false });
  if (!lease || !(await lease.confirm(key))) throw Error("Missing fixture lease");
  close.push(async () => lease.close());
  async function revoke() {
    grant.state = "partially_revoked";
    grant.generation++;
    grant.disabledKeys = [key];
    await leases.fence(fixture.name);
  }
  const adapter = await isolatedRevision({
    devicePublisher: { plugin: fixture.name, version: fixture.version, revision: "rev" },
    manifest: fixture,
    section: {
      entry: "./index.mjs",
      manifest: staticManifestOf(fixture),
      configSchemas: { deployment: configJsonSchema(schema) },
    },
    deviceEngines: {
      e2b: () =>
        !engine
          ? undefined
          : {
              idleMinutes: () => 10,
              db: h.db,
              endpoint,
              deploymentId: () => DEPLOYMENT,
              create: intents,
            },
    },
    revision: "rev",
    identity: { login: new URL(runtimeUrl).username, url: runtimeUrl },
    backend: testEngineBackend({ image: "sandbox", socketDir: root }),
    postgresSocket: "/tmp/.s.PGSQL.5432",
    package: { root: root, files: new Map() },
    runtimeUrl,
    session: "test-host",
    socketDir: root,
    signal: controller.signal,
    codecSinkBudget: new CodecSinkBudget(),
    quota: new IsolatedExtensionQuota(),
    cleanupFault() {},
    rls: "enforce",
    databaseTimeouts: { statementMs: 60000, idleInTransactionMs: 30000 },
    roles: ["worker", "gateway"],
    effective,
    authorize: async () => ({
      signal: controller.signal,
      authoritySignal: lease.signal(key),
      release() {},
      confirm: () => lease.confirm(key),
    }),
    broker: {
      plugin: fixture.name,
      current: () => true,
      network: async () => false,
      effects: () => {
        throw Error("unexpected effect");
      },
      keys: () => {
        throw Error("unexpected key");
      },
    },
  });
  let point: DeviceProvider | undefined;
  const ctx = {
    kv: createKv(redis, "device-e2b"),
    signal: controller.signal,
    draining: controller.signal,
    log,
    ledger: { add() {} },
    provide(key: string, p: DeviceProvider) {
      expect(key).toBe(DEVICE_PROVIDER_EXTENSION_POINT);
      point = p;
    },
  } as unknown as KernelExtensionContext;
  close.push(async () => {
    await adapter.dispose?.(ctx);
    controller.abort();
  });
  await adapter.setup(ctx);
  if (!point) throw Error("Registration missing");
  const provider = point;
  let application: ReturnType<typeof production> | undefined;
  const app = () => (application ??= production({ lease, controller, provider }));
  // Feed the existing named codec cases through the provider's public methods.
  // Only SandboxService's row publications are simulated here. The dispatch,
  // allocation id, permission lease and Redis holder come from the production path.
  async function run(method: DeviceHostMethod, args: object, id = deviceId) {
    const { providers, entry, leases } = await app();
    const { accountAuthority } = await import("../../src/sandbox/device-call-authority.js");
    const signal = AbortSignal.timeout(30000);
    const exclusive = [
      "createFileSystem",
      "create",
      "resume",
      "suspend",
      "destroy",
      "destroyFileSystem",
    ].includes(method);
    const held = exclusive
      ? await leases.acquireExclusive(id, signal)
      : await leases.acquireShared(id, 8, signal, 30000);
    try {
      if (method === "createFileSystem")
        await sql`INSERT INTO capybara.device_instances(device_id,org_id,provider,status,generation) VALUES (${id},${org},'device-e2b','creating',1) ON CONFLICT (device_id) DO NOTHING`.execute(
          pool,
        );
      const impl = providers.bound(entry, {
        deviceId: id,
        lease: held,
        authority: accountAuthority({ accountId: admin, conversationId: "conversation" }),
      }).impl;
      const value = await withOrgScope(org, () =>
        invokeDeviceMethod(impl, { method, args } as never, signal),
      );
      if (method === "createFileSystem")
        await sql`UPDATE capybara.device_instances SET fs_status='ready',fs_handle=${JSON.stringify(value)}::jsonb WHERE device_id=${id}`.execute(
          pool,
        );
      if (method === "create")
        await sql`UPDATE capybara.device_instances SET status='running',handle=${JSON.stringify(value)}::jsonb,generation=2,instance_limits='{"mode":"sandbox","network":{"kind":"open-public","hosts":[]},"networkGeneration":2}' WHERE device_id=${id}`.execute(
          pool,
        );
      if (method === "suspend" || method === "resume")
        await sql`UPDATE capybara.device_instances SET status=${method === "suspend" ? "suspended" : "running"} WHERE device_id=${id}`.execute(
          pool,
        );
      return value;
    } finally {
      await held.release();
    }
  }
  return {
    run,
    app,
    reconcile: new E2bCreateReconcile(
      h.db,
      h.txHost,
      keys,
      new CloudSchedule(outbox),
      markers,
      outbox,
      new E2bInventoryHost({ e2bEndpoint: () => endpoint }),
      { e2bEndpoint: () => endpoint },
    ),
    revoke,
    endpoint,
    provider,
    h,
    controller,
    lease,
  };
}
it("refuses an isolated registration without the E2B engine before any send", async () => {
  const closed = await replica(false);
  await expect(closed.run("createFileSystem", { name, limits })).rejects.toThrow();
  expect(fake.calls).toHaveLength(0);
});
async function failure(pending: Promise<unknown>) {
  const result = await pending.then(
    () => undefined,
    (e) => e,
  );
  if (!(result instanceof Error)) throw Error("Expected a refusal");
  errors.push(result.stack ?? result.message);
  return result;
}
function checkCanaries(value: string) {
  for (const canary of [fake.apiKey, token]) {
    expect(canary.length).toBeGreaterThan(10);
    if (
      value.includes(canary) ||
      value.includes(Buffer.from(canary).toString("base64")) ||
      value.includes(Buffer.from(canary).toString("hex"))
    )
      throw Error("E2B canary escaped");
  }
}
// Inspect durable rows while the VM is live as well as after its retirement.
// PostgreSQL renders bytea in hex. Never report a row or a credential on failure.
async function checkStoredCanaries() {
  const tables = await sql<{ tablename: string }>`SELECT tablename FROM pg_tables
   WHERE schemaname='capybara'`.execute(pool);
  expect(tables.rows.map((t) => t.tablename)).toEqual(
    expect.arrayContaining([
      "device_create_intents",
      "sandbox_operation_intents",
      "accounts",
      "outbox",
      "audit_events",
    ]),
  );
  for (const { tablename } of tables.rows) {
    const result = await sql`SELECT to_jsonb(t)::text FROM capybara.${sql.id(tablename)} t`.execute(
      pool,
    );
    checkCanaries(JSON.stringify(result.rows));
  }
  // The fixture runs no worker. Mirror committed maintenance jobs into its private
  // BullMQ queue and leave them pending so both stores remain observable.
  const pending = await sql<{
    job_name: string;
    job_id: string;
    data: Record<string, unknown>;
  }>`SELECT job_name, job_id, data FROM capybara.outbox WHERE queue = ${MAINTENANCE_QUEUE_NAME}`.execute(
    pool,
  );
  for (const job of pending.rows) await queue.add(job.job_name, job.data, { jobId: job.job_id });
  const jobs = await queue.getJobs();
  expect(jobs.length).toBeGreaterThan(0);
  for (const job of jobs) checkCanaries(JSON.stringify(job.data));
  let cursor = "0";
  let sawKv = false;
  do {
    const [next, keys] = await redis.scan(cursor);
    cursor = next;
    for (const key of keys) {
      checkCanaries(key);
      if (key.includes(":kv:")) {
        sawKv = true;
        checkCanaries((await redis.get(key)) ?? "");
      }
    }
  } while (cursor !== "0");
  expect(sawKv).toBe(true);
}
it("uses both isolated revisions for one allocation, aborts a revoked upload and confines both canaries", async () => {
  const meter = metrics.kernelMeter();
  const create = meter.createCounter.bind(meter);
  vi.spyOn(metrics, "kernelMeter").mockReturnValue(meter);
  vi.spyOn(meter, "createCounter").mockImplementation((name, options) => {
    const counter = create(name, options);
    return {
      add(n, attrs, ctx) {
        attributes.push({ name, attrs });
        counter.add(n, attrs, ctx);
      },
    };
  });
  const a = await replica(),
    b = await replica();
  const fileSystem = (await a.run("createFileSystem", { name, limits })) as { id: string };
  const id = fileSystem.id;
  const h = { id, networkFence: { token: 2 } };
  const vm = fake.sandboxes.get(id);
  if (!vm) throw Error("Missing sandbox");
  token = vm.envdAccessToken;
  expect(await b.run("create", { name, limits, fileSystem, rules, fence: { token: 1 } })).toEqual({
    id,
  });
  const path = "/workspace/a";
  await a.run("writeFile", { h, path, bytes: new TextEncoder().encode("ok"), rules });
  expect(await b.run("readFile", { h, path, maxBytes: 10, rules })).toMatchObject({
    data: new TextEncoder().encode("ok"),
  });
  const tag = deviceExecTag(Date.now(), randomUUID());
  const req = {
    actor: { accountId: "a", conversationId: "c" },
    tag,
    command: "printf ok",
    rules,
    maxOutputBytes: 100,
    timeoutMs: 10000,
  };
  expect(await a.run("exec", { h, req })).toMatchObject({ stdout: "ok", exitCode: 0 });
  expect(await a.run("stat", { h, path, rules })).toEqual({ isDir: false, size: 2 });
  // List and scan are owner-only, even when a child declares the methods.
  const beforeOwnerCalls = fake.calls.length;
  await failure(b.run("list", { h, path: "/workspace", limit: 10 }));
  await failure(b.run("scan", { h, base: "/workspace" }));
  expect(fake.calls.length).toBe(beforeOwnerCalls);
  const bg = deviceExecTag(Date.now(), randomUUID());
  const background = {
    outputPath: "/workspace/out",
    retainUntilMs: Date.now() + 60000,
    taskId: "bt_aaaaaa",
  };
  await b.run("startBackground", { h, req: { ...req, tag: bg, background } });
  expect(await a.run("backgroundStatus", { h, tag: bg })).toMatchObject({ state: "exited" });
  expect(await a.run("backgroundTail", { h, tag: bg, fromByte: 0, maxBytes: 65536 })).toMatchObject(
    { stdout: "ok" },
  );
  expect(await a.run("kill", { h, tags: [bg] })).toMatchObject({ stopped: [bg] });
  await b.run("readFile", {
    h,
    path,
    maxBytes: 10,
    rules: { ...rules, publicNetwork: { allowlist: [] } },
  });
  expect(vm.network).toMatchObject({ allow_internet_access: false });
  expect(verbs.filter((v) => v === "kill.all")).toHaveLength(2);
  await b.run("suspend", { h });
  expect(vm.state).toBe("paused");
  expect(await a.run("resume", { h, rules })).toBe("resumed");
  expect(verbs.filter((v) => ["settle", "harden"].includes(v))).toEqual([
    "settle",
    "harden",
    "settle",
    "harden",
  ]);
  const owners = (method: string) =>
    [...sent]
      .filter(([, chunks]) =>
        Buffer.concat(chunks).includes(`"callback":"device-provider.${method}"`),
      )
      .map(([pid]) => pid);
  const first = owners("createFileSystem"),
    second = owners("create");
  expect(first).toHaveLength(1);
  expect(second).toHaveLength(1);
  expect(new Set([...first, ...second, process.pid]).size).toBe(3);
  // Abort with an outstanding envd send, after authority checks and before file.commit.
  await checkStoredCanaries();
  const before = verbs.filter((v) => v === "file.commit").length;
  let cancelled = false;
  fault = async (url, signal) => {
    if (url.pathname !== "/files") return;
    await b.revoke();
    cancelled = signal.aborted;
    signal.throwIfAborted();
  };
  await failure(b.run("writeFile", { h, path, bytes: new TextEncoder().encode("revoked"), rules }));
  expect(cancelled).toBe(true);
  const count = fake.calls.length;
  await failure(b.run("readFile", { h, path, maxBytes: 10, rules }));
  expect(fake.calls.length).toBe(count);
  expect(verbs.filter((v) => v === "file.commit")).toHaveLength(before);
  fault = undefined;
  await a.run("destroy", { h, fence: { token: 3 } });
  await a.run("destroyFileSystem", { fileSystem });
  expect(fake.sandboxes.size).toBe(0);
  const other = { deviceId: randomUUID() };
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider) VALUES (${other.deviceId},${org},'personal',${admin},'device-e2b')`.execute(
    pool,
  );
  fault = async (url) => {
    if (url.pathname === "/v2/sandboxes") throw Error([fake.apiKey, token].join(" "));
  };
  await failure(
    a.run("createFileSystem", { name: `cap-device-${other.deviceId}`, limits }, other.deviceId),
  );
  expect(attributes).toContainEqual({
    name: "capybara.device.e2b_transport_failures",
    attrs: { stage: "send" },
  });
  const wire = JSON.stringify({
    origin: API,
    method: "GET",
    path: "/v2/sandboxes",
    headers: { "X-API-Key": fake.apiKey },
    query: {},
  });
  const guarded = await failure(
    a.endpoint.sender(e2bEndpointDigest(API, DOMAIN))(wire, new AbortController().signal),
  );
  checkCanaries(guarded.message);
  expect(guarded).toMatchObject({ reason: "wire", sent: true });
  log.warn("E2B transport refused", { reason: guarded.message });
  await log.flush();
  const audit = await sql`SELECT * FROM capybara.audit_events`.execute(pool);
  expect(audit.rows).toContainEqual(
    expect.objectContaining({ action: "device.e2b_marker_initialized" }),
  );
  expect(logs.length).toBeGreaterThan(0);
  for (const chunks of pipes) {
    const text = Buffer.concat(chunks).toString("latin1");
    checkCanaries(text);
    expect(text.includes("config.prepare")).toBe(false);
    expect(text.includes(req.command)).toBe(false);
  }
  checkCanaries(JSON.stringify({ errors, logs, attributes, audit: audit.rows }));
  await checkStoredCanaries();
});

it("binds service launches, chunks requests, closes revoked viewers and enforces their cap", async () => {
  fault = undefined;
  const a = await replica(),
    b = await replica();
  const key = { deviceId: randomUUID() };
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider) VALUES (${key.deviceId},${org},'personal',${admin},'device-e2b')`.execute(
    pool,
  );
  const name = `cap-device-${key.deviceId}`;
  const fileSystem = (await a.run("createFileSystem", { name, limits }, key.deviceId)) as {
    id: string;
  };
  const id = fileSystem.id;
  const h = { id, networkFence: { token: 2 } };
  await b.run("create", { name, limits, fileSystem, rules, fence: { token: 1 } }, key.deviceId);
  const {
    rows: [allocation],
  } = await sql<{
    allocation_id: string;
  }>`SELECT allocation_id FROM capybara.device_provider_allocations WHERE device_id=${key.deviceId}`.execute(
    pool,
  );
  if (!allocation) throw Error("Missing service allocation");
  const service = "demo.browser";
  const spec = {
    name: service,
    runtime: "node",
    entry: "index.js",
    args: [],
    files: { "index.js": new TextEncoder().encode("service-private-canary") },
  };
  const beforeInvalid = fake.calls.length;
  await failure(a.run("ensureService", { h, spec: { ...spec, host: true }, rules }, key.deviceId));
  await failure(
    a.run(
      "ensureService",
      { h, spec, rules: { ...rules, privateHosts: ["private.invalid"] } },
      key.deviceId,
    ),
  );
  expect(fake.calls.length).toBe(beforeInvalid);
  const probe = { ...spec, entry: "", files: {} };
  expect(
    await a.run("ensureService", { h, spec: probe, rules, ifRunning: true }, key.deviceId),
  ).toMatchObject({ state: "stopped" });
  expect(services.launches.size).toBe(0);
  expect(await a.run("ensureService", { h, spec, rules }, key.deviceId)).toMatchObject({
    state: "running",
  });
  const launch = services.launches.get(service);
  expect(launch).toBeDefined();
  const tree =
    await sql`SELECT b.e2b_allocation_id FROM capybara.device_work_bindings b JOIN capybara.device_e2b_tags t ON t.tree_binding_id=b.id WHERE t.tag=${launch?.tag}`.execute(
      pool,
    );
  expect(tree.rows).toEqual([{ e2b_allocation_id: allocation.allocation_id }]);
  expect(await b.run("serviceStatus", { h, name: service }, key.deviceId)).toMatchObject({
    state: "running",
  });
  const body = new Uint8Array(65537).fill(44);
  const answer = (await b.run(
    "serviceRequest",
    { h, name: service, body, timeoutMs: 10000 },
    key.deviceId,
  )) as Uint8Array;
  expect(Buffer.from(answer).equals(body)).toBe(true);
  expect(services.relays.size).toBe(0);
  const open = async (maxBytes = 100, host = a) =>
    withOrgScope(org, async () => {
      const { sandbox } = await host.app();
      const held = await sandbox.holdForStream(
        key.deviceId,
        org,
        AbortSignal.timeout(30000),
        async ({ token, live }) =>
          mintStreamBinding({
            orgId: org,
            provider: "device-e2b",
            deviceId: key.deviceId,
            accountId: admin,
            conversationId: "conversation",
            rootConversationId: "conversation",
            holdToken: token,
            service,
            ticketHash: randomUUID(),
            connectionId: token,
            holdLive: live,
            connectionLive: () => true,
            expiresAt: performance.now() + 25000,
            maxBytes,
          }),
      );
      try {
        const stream = await held.p.openStream(held.h, { service }, held.signal);
        void stream.closed.then(
          () => held.release(),
          () => held.release(),
        );
        return stream;
      } catch (error) {
        await held.release();
        throw error;
      }
    });
  await failure(a.run("openStream", { h, target: { service } }, key.deviceId));
  const viewer = await open(4);
  const relayId = [...services.relays.keys()][0];
  if (!relayId) throw Error("Missing viewer relay");
  await viewer.send(Uint8Array.of(1, 2));
  expect((await viewer.messages[Symbol.asyncIterator]().next()).value).toEqual(Uint8Array.of(1, 2));
  await expect(viewer.send(Uint8Array.of(3))).rejects.toThrow();
  expect(await viewer.closed).toEqual({ reason: "cap" });
  await vi.waitFor(() => expect(services.relays.size).toBe(0));
  const withdrawn = await open(100, b);
  let revokedDuringSend = false;
  fault = async (url, signal) => {
    if (!url.pathname.endsWith("/StreamInput")) return;
    fault = undefined;
    await b.revoke();
    revokedDuringSend = signal.aborted;
    signal.throwIfAborted();
  };
  await expect(withdrawn.send(Uint8Array.of(9))).rejects.toThrow();
  await withdrawn.closed;
  expect.soft(revokedDuringSend).toBe(true);
  const stopped = await open();
  const beforeStop = fake.calls.length;
  await a.run("stopService", { h, name: service }, key.deviceId);
  expect(fake.calls.slice(beforeStop).some((c) => c.path.startsWith("/templates/"))).toBe(false);
  expect(services.relays.size).toBe(0);
  expect(await a.run("serviceStatus", { h, name: service }, key.deviceId)).toMatchObject({
    state: "stopped",
  });
  const binding =
    await sql`SELECT status FROM capybara.device_work_bindings WHERE e2b_allocation_id=${allocation.allocation_id}`.execute(
      pool,
    );
  expect(binding.rows).toEqual([{ status: "stopped" }]);
  stopped.close();
  await stopped.closed;
  await a.run("ensureService", { h, spec, rules }, key.deviceId);
  const blocked = await open();
  const state = await sql<{
    policy: string;
  }>`SELECT policy FROM capybara.device_e2b_network WHERE device_id=${key.deviceId}`.execute(pool);
  await sql`UPDATE capybara.device_e2b_network SET policy=${`unusable:${allocation.allocation_id}`} WHERE device_id=${key.deviceId}`.execute(
    pool,
  );
  const sent = verbs.filter((v) => v === "service.send").length;
  await expect.soft(blocked.send(Uint8Array.of(9))).rejects.toThrow();
  expect.soft(verbs.filter((v) => v === "service.send")).toHaveLength(sent);
  blocked.close();
  await blocked.closed;
  await sql`UPDATE capybara.device_e2b_network SET policy=${state.rows[0]?.policy} WHERE device_id=${key.deviceId}`.execute(
    pool,
  );
  const stream = await open();
  expect(services.relays.size).toBe(1);
  await sql`UPDATE capybara.device_provider_allocations SET state='retiring' WHERE allocation_id=${allocation.allocation_id}`.execute(
    pool,
  );
  await expect(stream.send(Uint8Array.of(4))).rejects.toThrow();
  await stream.closed;
  await vi.waitFor(() => expect(services.relays.size).toBe(0));
  expect(verbs.at(-1)).toBe("service.close");
  expect.soft(requestHeldWriter).toBe(false);
  expect.soft(serviceFrames.every((f) => f.incarnation === "one")).toBe(true);
  for (const chunks of pipes) {
    const frames = Buffer.concat(chunks);
    expect(frames.includes("service-private-canary")).toBe(false);
    expect(frames.includes(Buffer.from("service-private-canary").toString("base64"))).toBe(false);
    expect(frames.includes(relayId)).toBe(false);
  }
});

async function production(host: {
  lease: PermissionLease;
  controller: AbortController;
  provider: DeviceProvider;
}) {
  const { ExtensionInstance } = await import("../../src/extensions/instance.js");
  const { ExtensionRegistry } = await import("../../src/extensions/registry.js");
  const { InflightTracker } = await import("../../src/extensions/inflight.js");
  const { DeviceProviders } = await import("../../src/sandbox/providers.js");
  const { SandboxService } = await import("../../src/sandbox/sandbox.service.js");
  const { SandboxLeases } = await import("../../src/sandbox/leases.js");
  const { buildKernel, runConfig } = await import("../helpers/runs.js");
  const { E2bDispatch } = await import("../../src/sandbox/e2b-dispatch.js");
  const kernel = await buildKernel(
    runConfig({ pg: pg.url, redis: redisContainer.url }, { roles: ["api"], extensions: [] }),
  );
  const registry = kernel.app.get(ExtensionRegistry);
  close.push(async () => {
    registry.deactivate("device-e2b");
    await kernel.close();
  });
  const dispatch = kernel.app.get(E2bDispatch);
  const facade = vi.spyOn(dispatch, "facade");
  registry.activate({
    name: "device-e2b",
    version: "1.0.0",
    isolated: true,
    permissionLease: host.lease,
    confirmE2bProvider: ExtensionInstance.prototype.confirmE2bProvider,
    revisionKey: "rev",
    signal: host.controller.signal,
    provided: new Map([[DEVICE_PROVIDER_EXTENSION_POINT, host.provider]]),
    inflight: new InflightTracker("device-e2b"),
  } as never);
  const providers = kernel.app.get(DeviceProviders);
  const leases = kernel.app.get(SandboxLeases);
  const entry = providers.forDevice("device-e2b");
  if (!entry) throw Error("Missing E2B entry");
  const sandbox = kernel.app.get(SandboxService);
  // The isolated fixture is registered directly, without an installed marketplace grant.
  vi.spyOn(
    sandbox as unknown as { require: () => Promise<typeof entry> },
    "require",
  ).mockResolvedValue(entry);
  vi.spyOn(sandbox, "applyLimitsIfRunning").mockResolvedValue("unchanged");
  return { sandbox, leases, providers, entry, facade };
}

it("binds isolated E2B creation, viewer and reset through SandboxService across replicas", async () => {
  fault = undefined;
  const first = await replica();
  const a = await production(first),
    b = await production(await replica());
  const id = randomUUID(),
    name = `cap-device-${id}`;
  const signal = AbortSignal.timeout(30000);
  const { accountAuthority, WORKER_AUTHORITY } = await import(
    "../../src/sandbox/device-call-authority.js"
  );
  const authority = accountAuthority({ accountId: admin, conversationId: "conversation" });
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider) VALUES (${id},${org},'personal',${admin},'device-e2b')`.execute(
    pool,
  );
  await sql`INSERT INTO capybara.device_instances(device_id,org_id,provider,status,generation) VALUES (${id},${org},'device-e2b','creating',1)`.execute(
    pool,
  );
  await withOrgScope(org, async () => {
    const lease = await a.leases.acquireExclusive(id, signal);
    const scope = { deviceId: id, lease, authority };
    const p = a.providers.bound(a.entry, scope).impl;
    const create = { name, limits, signal };
    const before = fake.calls.length;
    await expect(a.entry.impl.createFileSystem(create)).rejects.toThrow();
    await expect(
      a.providers.bound(a.entry, { ...scope, authority: undefined }).impl.createFileSystem(create),
    ).rejects.toThrow();
    expect(fake.calls.length).toBe(before);
    const service = "demo.production";
    const baseline = { ...rules, writeRoots: "instance" as const, publicNetwork: "open" as const };
    const spec = {
      name: service,
      runtime: "node" as const,
      entry: "index.js",
      args: [],
      files: { "index.js": new TextEncoder().encode("production") },
    };
    const fs = await p.createFileSystem(create);
    try {
      const count = fake.calls.length;
      const worker = a.providers.bound(a.entry, { ...scope, authority: WORKER_AUTHORITY }).impl;
      await expect(worker.createFileSystem(create)).rejects.toThrow();
      await expect(
        p.createFileSystem({ ...create, name: `cap-device-${randomUUID()}` }),
      ).rejects.toThrow();
      expect(await p.createFileSystem(create)).toEqual(fs);
      expect(fake.calls.length).toBe(count);
      await sql`UPDATE capybara.device_instances SET fs_status='ready',fs_handle=${JSON.stringify(fs)}::jsonb WHERE device_id=${id}`.execute(
        pool,
      );
      const handle = await p.create({
        ...create,
        fileSystem: fs,
        rules: baseline,
        fence: { token: 1 },
      });
      const installed = {
        mode: "sandbox",
        network: { kind: "open-public", hosts: [] },
        networkGeneration: 2,
      };
      await sql`UPDATE capybara.device_instances SET status='running',handle=${JSON.stringify(handle)}::jsonb,generation=2,instance_limits=${JSON.stringify(installed)}::jsonb WHERE device_id=${id}`.execute(
        pool,
      );
      const h = { ...handle, networkFence: { token: 2 } };
      const sent = fake.calls.length;
      await expect(
        worker.writeFile(
          h,
          { path: "/workspace/a", bytes: new TextEncoder().encode("ok"), rules: baseline },
          signal,
        ),
      ).rejects.toThrow("E2B device authority unavailable");
      expect(fake.calls.length).toBe(sent);
      if (!p.ensureService) throw Error("Missing service method");
      await expect(
        p.ensureService({ ...h, networkFence: { token: 1 } }, spec, { rules: baseline }, signal),
      ).rejects.toThrow();
      expect(await p.ensureService(h, spec, { rules: baseline }, signal)).toMatchObject({
        state: "running",
      });
    } finally {
      await lease.release();
    }
    const held = await a.sandbox.holdForStream(id, org, signal, async ({ token, live }) =>
      mintStreamBinding({
        orgId: org,
        provider: "device-e2b",
        deviceId: id,
        accountId: admin,
        conversationId: "conversation",
        rootConversationId: "conversation",
        holdToken: token,
        service,
        ticketHash: randomUUID(),
        connectionId: token,
        holdLive: live,
        connectionLive: () => true,
        expiresAt: performance.now() + 25000,
        maxBytes: 100,
      }),
    );
    try {
      if (!held.p.ensureService) throw Error("Missing reach method");
      await expect(
        held.p.ensureService(held.h, spec, { rules: baseline }, held.signal),
      ).rejects.toThrow();
      expect(
        await held.p.ensureService(
          held.h,
          { ...spec, entry: "", files: {} },
          { ifRunning: true, rules: baseline },
          held.signal,
        ),
      ).toMatchObject({ state: "running" });
      const stream = await held.p.openStream(held.h, { service }, held.signal);
      await stream.send(Uint8Array.of(1));
      await first.revoke();
      await expect(stream.send(Uint8Array.of(2))).rejects.toThrow();
      await stream.closed;
    } finally {
      await held.release();
    }
    // cancelBeforeResume must be able to revoke an original tag without waking the VM.
    const maintenance = await b.leases.acquireExclusive(id, signal);
    try {
      const worker = b.providers.bound(b.entry, {
        deviceId: id,
        lease: maintenance,
        authority: WORKER_AUTHORITY,
      }).impl;
      const tag = deviceExecTag(Date.now(), randomUUID());
      await sql`INSERT INTO capybara.device_e2b_tags(org_id,device_id,tag,stopped) VALUES (${org},${id},${tag},false)`.execute(
        pool,
      );
      await worker.suspend(held.h, signal);
      await sql`UPDATE capybara.device_instances SET status='suspended',generation=3 WHERE device_id=${id}`.execute(
        pool,
      );
      expect(await worker.kill({ id: fs.id }, { tags: [tag] }, signal)).toEqual({
        killed: [],
        stopped: [],
      });
    } finally {
      await maintenance.release();
    }
    const bound = vi.spyOn(b.providers, "bound");
    expect(fake.sandboxes.has(fs.id)).toBe(true);
    await b.sandbox.resetFileSystem(id);
    expect(bound).toHaveBeenCalledOnce();
    expect(fake.sandboxes.has(fs.id)).toBe(false);
    const retired =
      await sql`SELECT a.state,i.phase FROM capybara.device_provider_allocations a JOIN capybara.device_create_intents i USING(org_id,allocation_id) WHERE a.device_id=${id}`.execute(
        pool,
      );
    expect(retired.rows).toEqual([{ state: "retired", phase: "deleted" }]);
    // A crash after retirement and before the final instance update must not strand reset.
    await sql`UPDATE capybara.device_instances SET fs_status='ready',fs_handle=${JSON.stringify(fs)}::jsonb WHERE device_id=${id}`.execute(
      pool,
    );
    const sent = fake.calls.length;
    await b.sandbox.resetFileSystem(id);
    expect(fake.calls.length).toBe(sent);
  });
});

async function pendingFiles() {
  fault = undefined;
  const host = await replica();
  const app = await production(host);
  const id = randomUUID();
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider) VALUES (${id},${org},'personal',${admin},'device-e2b')`.execute(
    pool,
  );
  await sql`INSERT INTO capybara.device_instances(device_id,org_id,provider,status,generation) VALUES (${id},${org},'device-e2b','creating',1)`.execute(
    pool,
  );
  const signal = AbortSignal.timeout(30000);
  const { accountAuthority } = await import("../../src/sandbox/device-call-authority.js");
  const lease = await app.leases.acquireExclusive(id, signal);
  const provider = app.providers.bound(app.entry, {
    deviceId: id,
    authority: accountAuthority({ accountId: admin, conversationId: null }),
    lease,
  }).impl;
  const create = () =>
    withOrgScope(org, () =>
      provider.createFileSystem({ name: `cap-device-${id}`, limits, signal }),
    ).finally(() => lease.release());
  return { id, host, app, create };
}

it("routes a Nest SandboxService reset through the global E2B dispatch", async () => {
  const { app, id, create } = await pendingFiles();
  const fs = await create();
  app.facade.mockClear();
  await withOrgScope(org, () => app.sandbox.resetFileSystem(id));
  expect(app.facade).toHaveBeenCalled();
  expect(fake.sandboxes.has(fs.id)).toBe(false);
});

it.each(["resetFileSystem", "destroyDevice"] as const)(
  "keeps %s outstanding after a lost create reply and an abandoned reconcile",
  async (operation) => {
    const { app, id, host, create } = await pendingFiles();
    fake.dropReplyNext({ method: "POST", path: /^\/v2\/sandboxes$/ });
    const before = new Set(fake.sandboxes.keys());
    const count = fake.sandboxes.size;
    await expect(create()).rejects.toThrow();
    expect(fake.sandboxes.size).toBe(count + 1);
    const vm = [...fake.sandboxes.keys()].find((key) => !before.has(key));
    if (!vm) throw Error("Missing lost sandbox");
    const {
      rows: [row],
    } = await sql<{
      allocation_id: string;
    }>`SELECT allocation_id FROM capybara.device_provider_allocations WHERE device_id=${id}`.execute(
      pool,
    );
    if (!row) throw Error("Expected a pending E2B allocation");
    const allocationId = row.allocation_id;
    // Advance the immutable test timestamps beyond the 168-hour reconciliation limit.
    await sql`ALTER TABLE capybara.device_create_intents DISABLE TRIGGER guard_device_create_intent`.execute(
      pool,
    );
    try {
      await sql`UPDATE capybara.device_create_intents SET dispatch_until=now()-interval '181 seconds',created_at=now()-interval '169 hours',retry_at=now()-interval '1 second' WHERE allocation_id=${allocationId}`.execute(
        pool,
      );
    } finally {
      await sql`ALTER TABLE capybara.device_create_intents ENABLE TRIGGER guard_device_create_intent`.execute(
        pool,
      );
    }
    expect(await withOrgScope(org, () => host.reconcile.run({ orgId: org, allocationId }))).toBe(
      "unresolved",
    );
    if (operation === "destroyDevice")
      await sql`UPDATE capybara.devices SET deleted_at=now() WHERE id=${id}`.execute(pool);
    await expect
      .soft(withOrgScope(org, () => app.sandbox[operation](id)))
      .rejects.toThrow(
        /unresolved E2B create.*restore.*pinned.*cleanup.*retired or lost.*deployment owner.*manual deletion/i,
      );
    expect(
      (
        await sql`SELECT files_destroyed_at IS NULL AS unconfirmed FROM capybara.devices WHERE id=${id}`.execute(
          pool,
        )
      ).rows,
    ).toEqual([{ unconfirmed: true }]);
    expect(
      (
        await sql`SELECT fs_resets,status FROM capybara.device_instances WHERE device_id=${id}`.execute(
          pool,
        )
      ).rows,
    ).toEqual([{ fs_resets: 0, status: "creating" }]);
    if (operation === "resetFileSystem") fake.sandboxes.delete(vm);
    await withOrgScope(org, () => host.reconcile.run({ orgId: org, allocationId }));
    expect(
      (
        await sql`SELECT phase,engine_resource_id FROM capybara.device_create_intents WHERE allocation_id=${allocationId}`.execute(
          pool,
        )
      ).rows,
    ).toEqual([
      operation === "resetFileSystem"
        ? { phase: "no_effect", engine_resource_id: null }
        : { phase: "deleted", engine_resource_id: vm },
    ]);
    expect(fake.sandboxes.has(vm)).toBe(false);
    await withOrgScope(org, () => app.sandbox[operation](id));
    if (operation === "resetFileSystem")
      expect(
        (
          await sql`SELECT fs_resets FROM capybara.device_instances WHERE device_id=${id}`.execute(
            pool,
          )
        ).rows,
      ).toEqual([{ fs_resets: 1 }]);
    else
      expect(
        (
          await sql`SELECT files_destroyed_at IS NOT NULL AS confirmed FROM capybara.devices WHERE id=${id}`.execute(
            pool,
          )
        ).rows,
      ).toEqual([{ confirmed: true }]);
  },
);

it.each(["DELETE", "404"])(
  "records confirmed removal despite revocation on the %s reply",
  async (kind) => {
    const { app, id, host, create } = await pendingFiles();
    const fs = await create();
    const other = await production(await replica());
    await sql`UPDATE capybara.device_instances SET status='none',fs_handle=${JSON.stringify(fs)}::jsonb,fs_status='ready' WHERE device_id=${id}`.execute(
      pool,
    );
    if (kind === "404") fake.sandboxes.delete(fs.id);
    const sender = host.endpoint.sender.bind(host.endpoint);
    let revoked = false;
    vi.spyOn(host.endpoint, "sender").mockImplementation((digest) => {
      const send = sender(digest);
      return async (wire, signal) => {
        try {
          return await send(wire, signal);
        } finally {
          const { path, method } = JSON.parse(wire);
          if (path === `/sandboxes/${fs.id}` && method === (kind === "404" ? "GET" : "DELETE")) {
            revoked = true;
            await host.revoke();
          }
        }
      };
    });
    const reset = () => withOrgScope(org, () => app.sandbox.resetFileSystem(id));
    await expect(reset()).rejects.toThrow();
    expect(revoked).toBe(true);
    expect(fake.sandboxes.has(fs.id)).toBe(false);
    const proof =
      await sql`SELECT a.state,i.phase FROM capybara.device_provider_allocations a JOIN capybara.device_create_intents i USING(org_id,allocation_id) WHERE a.device_id=${id}`.execute(
        pool,
      );
    expect(proof.rows).toEqual([{ state: "retired", phase: "deleted" }]);
    await withOrgScope(org, () => other.sandbox.resetFileSystem(id));
    expect(
      (
        await sql`SELECT fs_resets,fs_handle FROM capybara.device_instances WHERE device_id=${id}`.execute(
          pool,
        )
      ).rows,
    ).toEqual([{ fs_resets: 1, fs_handle: null }]);
    expect(
      fake.calls.filter((c) => c.method === "DELETE" && c.path === `/sandboxes/${fs.id}`),
    ).toHaveLength(kind === "404" ? 0 : 1);
  },
);

it.each(["generation", "lease"])("fences removal on mid-inspect %s loss", async (loss) => {
  const { app, id, create } = await pendingFiles();
  const fs = await create();
  const { WORKER_AUTHORITY } = await import("../../src/sandbox/device-call-authority.js");
  const signal = AbortSignal.timeout(30000);
  const lease = await app.leases.acquireExclusive(id, signal);
  const worker = app.providers.bound(app.entry, {
    deviceId: id,
    authority: WORKER_AUTHORITY,
    lease,
  }).impl;
  let injected = false;
  fault = async (url) => {
    if (url.pathname !== `/sandboxes/${fs.id}`) return;
    fault = undefined;
    if (loss === "generation")
      await sql`UPDATE capybara.device_instances SET generation=generation+1 WHERE device_id=${id}`.execute(
        pool,
      );
    else await lease.release();
    injected = true;
  };
  try {
    await expect(
      withOrgScope(org, () => worker.destroyFileSystemByName(`cap-device-${id}`, signal)),
    ).rejects.toThrow();
    expect(injected).toBe(true);
    expect(fake.sandboxes.has(fs.id)).toBe(true);
    expect(
      fake.calls.filter((c) => c.path === `/sandboxes/${fs.id}` && c.method === "DELETE"),
    ).toHaveLength(0);
  } finally {
    fault = undefined;
    await lease.release();
  }
});

it("does not retire files on a proxy 404", async () => {
  const { app, id, host, create } = await pendingFiles();
  const fs = await create();
  await sql`UPDATE capybara.device_instances SET status='none',fs_handle=${JSON.stringify(fs)}::jsonb,fs_status='ready' WHERE device_id=${id}`.execute(
    pool,
  );
  const sender = host.endpoint.sender.bind(host.endpoint);
  vi.spyOn(host.endpoint, "sender").mockImplementation((digest) => async (wire, signal) => {
    if (JSON.parse(wire).path === `/sandboxes/${fs.id}`)
      throw new E2bEndpointError("status", 404, false);
    return sender(digest)(wire, signal);
  });
  await expect(withOrgScope(org, () => app.sandbox.resetFileSystem(id))).rejects.toThrow();
  const result =
    await sql`SELECT a.state,i.phase FROM capybara.device_provider_allocations a JOIN capybara.device_create_intents i USING(org_id,allocation_id) WHERE a.device_id=${id}`.execute(
      pool,
    );
  expect(result.rows).toEqual([{ state: "bound", phase: "identified" }]);
  expect(fake.sandboxes.has(fs.id)).toBe(true);
});
