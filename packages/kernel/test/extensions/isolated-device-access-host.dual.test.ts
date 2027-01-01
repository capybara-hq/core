import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEVICE_HOST_KEY_PREFIX,
  DEVICE_SERVICE_FILES_MAX_BYTES,
  type DeviceServiceSpec,
  type DeviceServiceUploadChunk,
  type DeviceServiceUploadRef,
  deviceServiceFilesDigest,
  type PersonalDeviceView,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import {
  FakeDialInMachine,
  fakeHostServiceRunning,
  grantPackageRevision,
  prepareRlsTestDb,
  registerTestExtensionNames,
  setFakeHostConsent,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { grantIsolatedRevisions } from "../../../testing/src/isolation/kernel.js";
import { closeKernelApp, kernelAppHttp, kernelAppPort, startKernelApp } from "../../src/app.js";
import { resolveCapacity, STANDARD_CAPACITY } from "../../src/config/capacity-presets.js";
import { type AppendEvent, EventLog } from "../../src/conversations/event-log.js";
import { ExternalConversationsService } from "../../src/conversations/external/external-conversations.service.js";
import { stopInTx } from "../../src/conversations/external/service/writes.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ServiceEventProcessor, ServiceEvents } from "../../src/device-access/service-events.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { deviceLeaseKey } from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { EffectiveConfigs } from "../../src/extensions/effective-config.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { IsolatedLanes } from "../../src/extensions/isolated/lanes.js";
import { NodeBudgetReader } from "../../src/extensions/isolated/node-budget.js";
import { resolveUpstreamTarget } from "../../src/extensions/isolated/pg-upstream-target.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import {
  ExtensionRevisionGrants,
  fullAccessKey,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { attachCallScope, endCall, markCallLive } from "../../src/tools/call-scope.js";
import { UI_CALL_TIMEOUT_MS } from "../../src/ui/time-limits.js";
import { approveFixture, hostCeiling, hostMachine } from "../device-access/host-fixture.js";
import { asUser, cookieJar } from "../helpers/http.js";
import { accountsFor, legacyDbFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { bootstrapFixture, fakeDialInPkg, pluginTgz } from "../helpers/plugin-packages.js";
import { createOrg, enableExtensions, PW, runConfig, waitFor } from "../helpers/runs.js";

/**
 * Container evidence of 5.1e (wiring design, PR split item 5): a Local-Agents-like conversation
 * target in a real isolated child on two replicas, with host services on `fake-dial-in` machines.
 * Its org UI action starts and asks the host service for the person (`ensureHostService`,
 * `hostRequest`); its `onServiceEvent` handler mirrors each event into a conversation through the
 * service mirror (org, owner and device bound by the host, the conversation named per write). The
 * device realm comes from the live revision grant only.
 */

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

const PROVIDER = "fake-dial-in";
/**
 * Two copies of the fixture: each revocation kind gets its own revision (revocations carry over).
 * The kernel admits host requests only to the Local Agents service (`local-agents.agents`,
 * `LocalAdmissions.prepare`), so the first copy carries that name; the second one's requests are
 * refused `invalid_request` and it only starts its service.
 */
const EXT = "local-agents";
const EXT_B = "host-agents-b";
const SVC = "agents";
const HOST_KEY = `${DEVICE_HOST_KEY_PREFIX}${SVC}`;
const keyOf = (ext: string) => `${ext}.${SVC}`;
/** The host service's one file, the same bytes the child sends (the owner consented to them). */
const SCRIPT = "export {};\n";
const spec = (): DeviceServiceSpec => ({
  name: SVC,
  runtime: "node",
  entry: "main.mjs",
  args: [],
  host: true,
  files: { "main.mjs": new TextEncoder().encode(SCRIPT) },
});

/**
 * The isolated fixture (no imports: the child loads it from its own package root).
 * - The `page` action runs for `args.person`: `run` starts the host service and asks it
 *   (`text`), `request` only asks a running service, `devices` lists the person's personal devices, `kept` and `forged` use a person
 *   handle this invocation did not get. Every refusal is answered as `refused:<code>`.
 * - The service handler parses the event body `{ write, log, id }`, appends one message to
 *   conversation `write` naming the child's pid and the seq, and, when that write is refused,
 *   records `refused:<code>` in conversation `log` (one the handler may write).
 */
const fixtureEntry = (name: string) => `
const SVC = ${JSON.stringify(SVC)};
const enc = (t) => new TextEncoder().encode(t);
const dec = (b) => new TextDecoder().decode(b);
const spec = () => ({ name: SVC, runtime: "node", entry: "main.mjs", args: [], host: true,
  files: { "main.mjs": enc(${JSON.stringify(SCRIPT)}) } });
let kept;
// an identity (no SDK import in the child): the packing helper adds the fixture purposes
const defineExtension = (def) => def;
export default defineExtension({
  name: ${JSON.stringify(name)}, version: "1.0.0", sdk: "^0.1.0-rc.0",
  provides: ["conversation-target@1"],
  permissions: { tools: ["cold"], deviceAccess: { services: [SVC, "cold"], hostServices: [SVC] }, ui: { views: ["page"] } },
  ui: [{ id: "page", title: { en: "Agents", zh: "智能体" }, slot: "org.page", kind: "view" }],
  setup(ctx) {
    ctx.tools.register({ name: "cold", description: "Start the fixture service", inputSchema: { type: "object", properties: {}, additionalProperties: false } }, async (_input, call) => {
      const files = Object.fromEntries(Array.from({ length: 1024 }, (_, i) => [
        i === 0 ? "main.mjs" : "lib/" + i + ".mjs",
        new Uint8Array(${DEVICE_SERVICE_FILES_MAX_BYTES} / 1024).fill(i % 251)
      ]));
      try {
        const result = await ctx.deviceAccess.ensureService(call, {
          name: "cold", runtime: "node", entry: "main.mjs", args: [], files,
        });
        return { content: [{ type: "text", text: result.state }] };
      } catch (error) {
        return { content: [{ type: "text", text: (error.cause?.code ?? error.code) + " " + error.message }], isError: true };
      }
    });
    ctx.provide("conversation-target@1", {
      async targets() {
        return [{ key: "agent", label: { en: String(process.pid), zh: "智能体" }, devices: [] }];
      },
      async start() {}, async send() {}, async answer() {}, async stop(a) {
        try {
          await ctx.deviceAccess.hostRequest({ person: a.person, deviceId: a.deviceId }, {
            service: SVC, body: enc(JSON.stringify({ op: "stop", conversationId: a.conversationId })),
            timeoutMs: 4000, ifRunning: true });
        } catch (error) {
          if (error.code !== "not_running") throw error;
        }
      }, async deleted() {},
    });
    ctx.deviceAccess.onServiceEvent(SVC, async (e) => {
      const m = JSON.parse(dec(e.body));
      const message = (id, text) => [{ type: "external_message",
        payload: { messageId: id, role: "assistant", text } }];
      try {
        await ctx.conversations.appendExternal({ orgId: e.orgId, conversationId: m.write,
          events: message(m.id, "pid:" + process.pid + " seq:" + e.seq + " account:" + e.accountId) });
      } catch (err) {
        if (!m.log) throw err;
        await ctx.conversations.appendExternal({ orgId: e.orgId, conversationId: m.log,
          events: message(m.id + "-refused", "refused:" + (err && err.code ? err.code : "none")) });
      }
    });
    ctx.ui.view("page", async () => ({ blocks: [{ type: "text", markdown: "Agents" }] }));
    ctx.ui.action("page", async (a) => {
      const say = (t) => ({ toast: { en: t, zh: t } });
      if (a.scope === "platform") return say("org only");
      const p = a.payload || {};
      const previous = kept;
      kept = a.person;
      const person = a.actionId === "kept" ? previous
        : a.actionId === "forged" ? { ...a.person } : a.person;
      const at = { person, deviceId: p.deviceId };
      let step = "devices";
      try {
        if (a.actionId === "devices")
          return say(JSON.stringify(await ctx.deviceAccess.personalDevices({
            orgId: a.orgId, accountId: a.accountId })));
        step = "ensure";
        const status = a.actionId === "request" ? undefined : await ctx.deviceAccess.ensureHostService(at, spec());
        step = "request";
        const answer = await ctx.deviceAccess.hostRequest(at, {
          service: SVC, body: enc(JSON.stringify({ op: "detect" })), timeoutMs: 4000 });
        return say("ok " + (status ? status.state + " " : "") + dec(answer));
      } catch (err) {
        return say(step + " refused:" + (err && err.code ? err.code : "none"));
      }
    });
  },
});`;

const fixtureTgz = (name: string) =>
  pluginTgz({
    manifest: { name, version: "1.0.0" },
    extension: {
      manifest: {
        provides: ["conversation-target@1"],
        permissions: {
          tools: ["cold"],
          deviceAccess: { services: [SVC, "cold"], hostServices: [SVC] },
          ui: { views: ["page"] },
        },
        ui: [{ id: "page", title: { en: "Agents", zh: "智能体" }, slot: "org.page", kind: "view" }],
      } as never,
      entry: fixtureEntry(name),
    },
  });

let pgc: TestContainer;
let rdc: TestContainer;
let root: string;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let cli: Awaited<ReturnType<typeof openExtensionCli>>;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
const apps: Awaited<ReturnType<typeof startKernelApp>>[] = [];
const children = new Set<ReturnType<typeof spawn>>();
/** Each child's package root: under its replica's own `extensionHost.dir` (`app-<index>`). */
const rootOf = new Map<number, string>();
const machines: FakeDialInMachine[] = [];
const logLines: string[] = [];
let orgId: string;
let ownerId: string;
let revisionA: RevisionIdentity;
let revisionB: RevisionIdentity;

const appA = () => apps[0] as (typeof apps)[number];
const appB = () => apps[1] as (typeof apps)[number];

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis()]);
  root = await mkdtemp(join(tmpdir(), "capybara-host-"));
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  redis = new Redis(rdc.url);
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
    if (worker.pid !== undefined) rootOf.set(worker.pid, options.packageRoot);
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
  const [bytesA, bytesB, dialIn] = await Promise.all([
    fixtureTgz(EXT),
    fixtureTgz(EXT_B),
    fakeDialInPkg(),
  ]);
  await writeFile(join(root, "a.tgz"), bytesA);
  await writeFile(join(root, "b.tgz"), bytesB);
  // the device provider is a bootstrap plugin (in process): a config-declared archive runs isolated
  bootstrap = await bootstrapFixture([{ bytes: dialIn, required: false }]);
  const config = runConfig(
    { pg: pgc.url, redis: rdc.url },
    {
      extensions: [join(root, "a.tgz"), join(root, "b.tgz")],
      extensionPermissions: { autoApprove: false },
      roles: ["api", "worker", "gateway"],
      devices: { dialIn: { reconnectGraceSeconds: 1, leaseTtlMs: 6000 } },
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
  await registerTestExtensionNames([EXT, EXT_B, PROVIDER]);
  config.db = await prepareRlsTestDb(config.db);
  const log = createLogger("info", { write: (line) => void logLines.push(line) });
  // Exercise the same operator review used before either isolated test harness starts.
  const archives = [join(root, "a.tgz")];
  expect(await grantIsolatedRevisions(config, archives, {}, log)).toEqual([
    { plugin: EXT, realms: ["device"] },
  ]);
  expect(await grantIsolatedRevisions(config, archives, {}, log, { [EXT]: [SVC] })).toEqual([]);
  revisionA = {
    plugin: EXT,
    version: "1.0.0",
    sha512: createHash("sha512").update(bytesA).digest("hex"),
  };
  cli = await openExtensionCli(config, log);
  const reviewed = await asPlatform("inspect the test operator grant", () =>
    cli.app.get(ExtensionRevisionGrants).get(revisionA),
  );
  expect(reviewed).toMatchObject({
    source: "operator_cli",
    generation: 1,
    realms: { device: [HOST_KEY] },
  });
  expect(reviewed?.realms.server).toBeUndefined();
  revisionB = (await grantPackageRevision(cli.app as never, bytesB, { host: "available" }))
    .revision;
  await grantPackageRevision(cli.app as never, dialIn, { host: "available" });
  for (const index of [0, 1]) {
    apps.push(
      await startKernelApp(
        { ...config, extensionHost: { ...config.extensionHost, dir: join(root, `app-${index}`) } },
        {
          logger: log,
          env: {},
          bootstrap: { dir: bootstrap.dir },
          bootstrapManifest: bootstrap.manifest,
        } as never,
        { signals: new EventEmitter() },
      ),
    );
  }
  pool.push(...(await Promise.all(Array.from({ length: 4 }, preload))));
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  orgId = await createOrg(await sessionOn(appA(), "owner"));
  await enableExtensions(raw, orgId, PROVIDER, EXT, EXT_B);
  for (const app of apps) {
    await waitFor(async () => app.get(DeviceProviders).forDevice(PROVIDER) ?? null);
    for (const name of [EXT, EXT_B])
      await waitFor(async () => app.get(ExtensionRegistry).current(name) ?? null, 30_000, name);
  }
});

afterAll(async () => {
  for (const m of machines.splice(0)) await m.close().catch(() => {});
  redis?.disconnect();
  await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
  await cli?.close();
  await bootstrap?.cleanup();
  await raw?.destroy();
  for (const child of children) child.kill();
  vi.restoreAllMocks();
  await Promise.all([pgc?.stop(), rdc?.stop(), root && rm(root, { force: true, recursive: true })]);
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

interface Member {
  accountId: string;
  login: string;
}

const newMember = async (): Promise<Member> => {
  const login = `m-${randomUUID().slice(0, 8)}`;
  const accountId = (
    await accountsFor(db).createLocal({ login, password: PW, displayName: `Dev ${login}` })
  ).id;
  await testMembers(db).add(orgId, accountId, "member", ownerId);
  return { accountId, login };
};

/** A connected fake machine of a device: the ops it was asked, in order, and the armed holds. */
interface Machine {
  deviceId: string;
  machineId: string;
  credential: string;
  ext: string;
  ops: string[];
  cold?: { paths: number; total: number; last: number | undefined };
  holds: { match: (body: Body) => boolean; reached: () => void; released: Promise<void> }[];
  socket?: FakeDialInMachine;
}

type Body = { op?: string; host?: boolean; ifRunning?: boolean };

/** A host service start the machine runs (not the kernel's `ifRunning` status probe). */
const hostStart = (b: Body) => b.op === "service.ensure" && b.host === true && b.ifRunning !== true;

/** Connects the device's machine to `app` (its hello reports the host ceiling). */
async function connect(m: Machine, app = appA(), useLoginLimit = false): Promise<void> {
  const socket = await FakeDialInMachine.connect({
    url: `ws://127.0.0.1:${kernelAppPort(app)}/device/connect`,
    credential: m.credential,
    // The real device takes its cap from the login grant. The fake otherwise offers just 1 MiB.
    ...(useLoginLimit && {
      maxFrameBytes: app.get(KernelConfigService).get().devices.dialIn.maxFrameBytes,
    }),
    hello: { consent: hostCeiling },
  });
  machines.push(socket);
  m.socket = socket;
  const handler = hostMachine(m.deviceId, m.machineId, m.ext);
  // Independently reconstruct the cold start on the receiving side of the real socket.
  let upload: { id: string; name: string; digest: string; bytes: Buffer; next: number } | undefined;
  socket.onRequest(async (raw) => {
    const body = raw as Body;
    if (typeof body.op === "string") m.ops.push(hostStart(body) ? "host.start" : body.op);
    const at = m.holds.findIndex((h) => h.match(body));
    const held = at >= 0 ? m.holds.splice(at, 1)[0] : undefined;
    if (held) {
      held.reached();
      await held.released;
    }
    if (body.op === "service.upload") {
      const chunk = raw as DeviceServiceUploadChunk;
      expect(chunk.total).toBe(64 * 1024 * 1024);
      upload ??= {
        id: chunk.id,
        name: chunk.name,
        digest: chunk.filesDigest,
        bytes: Buffer.alloc(chunk.total),
        next: 0,
      };
      expect(chunk.id).toBe(upload.id);
      expect(chunk.name).toBe(upload.name);
      expect(chunk.filesDigest).toBe(upload.digest);
      expect(chunk.offset).toBe(upload.next);
      const bytes = Buffer.from(chunk.data, "base64");
      expect(bytes.length).toBeGreaterThan(0);
      upload.bytes.set(bytes, chunk.offset);
      upload.next += bytes.length;
      return { ok: true, result: { id: chunk.id, next: upload.next } };
    }
    if (body.op === "service.ensure" && !body.host && !body.ifRunning) {
      const {
        spec,
        filesDigest,
        upload: ref,
      } = raw as {
        spec: { name: string };
        filesDigest: string;
        upload: DeviceServiceUploadRef;
      };
      if (!upload || !ref) throw Error("Missing cold upload");
      expect(spec).not.toHaveProperty("files");
      expect(ref.id).toBe(upload.id);
      expect(spec.name).toBe(upload.name);
      expect(filesDigest).toBe(upload.digest);
      expect(upload.next).toBe(upload.bytes.length);
      let offset = 0;
      const files: Record<string, Uint8Array> = {};
      for (const [path, length] of ref.files) {
        files[path] = upload.bytes.subarray(offset, offset + length);
        offset += length;
      }
      expect(offset).toBe(upload.next);
      expect(deviceServiceFilesDigest(files)).toBe(filesDigest);
      m.cold = {
        paths: Object.keys(files).length,
        total: offset,
        last: files["lib/1023.mjs"]?.at(-1),
      };
      upload = undefined;
      return {
        ok: true,
        result: {
          name: spec.name,
          state: "running",
          startedAt: new Date().toISOString(),
          stateDir: "/fake/service",
          filesDigest,
        },
      };
    }
    return handler(raw);
  });
  await waitFor(
    async () => (await redis.get(deviceLeaseKey(m.deviceId))) !== null,
    10_000,
    "lease held",
  );
}

/** Holds the machine's next request `match` takes until `release()`; `arrived` once it came. */
function hold(m: Machine, match: (body: Body) => boolean) {
  let release: () => void = () => {};
  let reached: () => void = () => {};
  const released = new Promise<void>((r) => {
    release = r;
  });
  const arrived = new Promise<void>((r) => {
    reached = r;
  });
  m.holds.push({ match, reached, released });
  return { release, arrived };
}

/** A `fake-dial-in` personal device of `member`'s, its machine connected, consents recorded. */
async function machineOf(
  member: Member,
  ext = EXT,
  opts: { consent?: boolean; useLoginLimit?: boolean } = {},
) {
  const device = await withOrgScope(orgId, () =>
    appA()
      .get(TransactionHost)
      .run(async () => {
        const { id: deviceId } = await appA()
          .get(DevicesService)
          .createDialIn(orgId, member.accountId, PROVIDER, `Box ${randomUUID().slice(0, 6)}`);
        const issued = await appA().get(DialInMachines).issue({
          orgId,
          deviceId,
          accountId: member.accountId,
          name: "box",
          os: "darwin",
          arch: "arm64",
          programVersion: "0.1.0",
        });
        return { deviceId, credential: issued.credential, machineId: issued.machineId };
      }),
  );
  const m: Machine = { ...device, ext, ops: [], holds: [] };
  await connect(m, appA(), opts.useLoginLimit);
  await approveFixture(db, orgId, m.deviceId, member.accountId, keyOf(ext), spec());
  if (opts.consent !== false) setFakeHostConsent(m.deviceId, keyOf(ext), true);
  return m;
}

const sessions = new Map<string, Awaited<ReturnType<typeof sessionOn>>>();

/** Runs the fixture's `page` action as `member` on `app`: status and toast (or the error body). */
async function action(
  member: Member,
  actionId: string,
  payload: Record<string, unknown>,
  app = appA(),
  ext = EXT,
) {
  const key = `${apps.indexOf(app)}:${member.login}`;
  let req = sessions.get(key);
  if (!req) {
    req = await sessionOn(app, member.login);
    sessions.set(key, req);
  }
  const res = await req({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/ui/actions/${ext}/page`,
    payload: { actionId, payload },
  });
  const body = res.json() as { toast?: { en: string }; error?: { code: string } };
  return { status: res.statusCode, text: body.toast?.en ?? body.error?.code ?? res.body };
}

/** An external conversation of `ext` owned by `accountId` on `deviceId`. */
async function conversation(accountId: string, deviceId: string | null, ext = EXT) {
  const id = randomUUID();
  await withOrgScope(orgId, () =>
    db
      .insertInto("conversations")
      .values({
        id,
        org_id: orgId,
        kind: "external",
        agent_id: null,
        account_id: accountId,
        device_id: deviceId,
        source: "web",
        external: JSON.stringify({ extension: ext, targetKey: "agent", label: "Local" }),
      } as never)
      .execute(),
  );
  return id;
}

const messages = (conversationId: string) =>
  db
    .selectFrom("conversation_events")
    .select("payload")
    .where("conversation_id", "=", conversationId)
    .where("type", "=", "external_message")
    .orderBy("seq")
    .execute()
    .then((rows) => rows.map((r) => (r.payload as { text: string }).text));

const eventRows = (deviceId: string) =>
  db
    .selectFrom("device_service_events")
    .select(["seq", "delivered_at"])
    .where("device_id", "=", deviceId)
    .orderBy("seq")
    .execute();

const cursorOf = async (deviceId: string) =>
  Number(
    (
      await db
        .selectFrom("device_service_event_cursors")
        .select("delivered_seq")
        .where("device_id", "=", deviceId)
        .executeTakeFirst()
    )?.delivered_seq ?? 0,
  );

const placements = (deviceId: string) =>
  db
    .selectFrom("device_host_services")
    .select(["extension", "service", "stop_owed_at"])
    .where("device_id", "=", deviceId)
    .execute();

/** The provider reports one event of the host service (`body` JSON). */
const report = (
  deviceId: string,
  seq: number,
  body: Record<string, unknown>,
  app = appA(),
  ext = EXT,
) =>
  app.get(ServiceEvents).record(PROVIDER, {
    deviceId,
    service: keyOf(ext),
    seq,
    body: new TextEncoder().encode(JSON.stringify(body)),
  });

const childPids = () => [...children].map((c) => c.pid);

/** A personal device row of `member`'s with no machine (a conversation may name it). */
const bareDevice = (member: Member) =>
  withOrgScope(orgId, () =>
    appA()
      .get(TransactionHost)
      .run(
        async () =>
          (
            await appA()
              .get(DevicesService)
              .createDialIn(orgId, member.accountId, PROVIDER, `Spare ${randomUUID().slice(0, 6)}`)
          ).id,
      ),
  );

/** The kernel log lines of `deviceId`'s event deliveries that say `what`. */
const deliveryLines = (deviceId: string, what: string) =>
  logLines.filter((l) => l.includes(what) && l.includes(deviceId));
const FAILED = "device service event delivery failed; retrying";
const DROPPED = "device service event dropped: the host service permission was revoked";
const NO_HANDLER = "device service event dropped: the extension registered no handler";

/**
 * Runs `during` while the handler of `report`'s event is held inside its write to
 * `conversationId` (the test holds that conversation's row lock): the delivery is in flight.
 */
async function whileWriteHeld(
  conversationId: string,
  reportIt: () => Promise<unknown>,
  during: () => Promise<void>,
) {
  await raw.connection().execute(async (conn) => {
    await sql`BEGIN`.execute(conn);
    await sql`SELECT id FROM capybara.conversations WHERE id = ${conversationId} FOR UPDATE`.execute(
      conn,
    );
    try {
      expect(await reportIt()).toBe("stored");
      await waitFor(
        async () =>
          Number(
            (
              await sql<{ n: string }>`SELECT count(*) AS n FROM pg_stat_activity
                WHERE wait_event_type = 'Lock' AND query ILIKE '%conversations%'`.execute(raw)
            ).rows[0]?.n ?? 0,
          ) > 0,
        30_000,
        "the handler's write waits",
      );
      await during();
    } finally {
      await sql`ROLLBACK`.execute(conn);
    }
  });
}

describe("isolated host services on two replicas (5.1e PR 5)", () => {
  let owner: Member;
  let device: Machine;
  let own: string;
  /** The last seq the provider reported for `device`. */
  let cursor = 0;

  beforeAll(async () => {
    owner = await newMember();
    device = await machineOf(owner);
    own = await conversation(owner.accountId, device.deviceId);
  });

  it("delivers a cold service at the file limit through the default request bucket and dial-in", async () => {
    const app = appA();
    const config = app.get(KernelConfigService).get();
    expect(resolveCapacity(config.extensionHost?.capacity)).toEqual(STANDARD_CAPACITY);
    expect(config.devices.dialIn.maxFrameBytes).toBe(16 * 1024 * 1024);
    const tool = app
      .get(ExtensionHost)
      .tools()
      .find((t) => t.plugin === EXT && t.spec.name === "cold");
    if (!tool?.isolated) throw Error("Missing isolated fixture tool");
    const machine = await machineOf(owner, EXT, { useLoginLimit: true });
    expect(machine.socket?.maxFrameBytes).toBe(16 * 1024 * 1024);
    const conversationId = await conversation(owner.accountId, machine.deviceId);
    const effective = await withOrgScope(orgId, () => app.get(EffectiveConfigs).get(orgId, EXT));
    if (!effective.ok) throw Error("Invalid fixture config");
    const call: ToolCallContext = {
      config: effective.config,
      orgId,
      accountId: owner.accountId,
      ownerAccountId: owner.accountId,
      agentId: randomUUID(),
      conversationId,
      rootConversationId: conversationId,
      callId: randomUUID(),
      idempotencyKey: randomUUID().replaceAll("-", "").padEnd(64, "0"),
      signal: new AbortController().signal,
    };
    attachCallScope(call, {
      deadlineAt: performance.now() + config.tools.timeoutMs,
      runId: randomUUID(),
      step: 0,
      rootConversationId: conversationId,
      unattended: false,
      agentVersion: 1,
    });
    markCallLive(call);
    const invoke = vi.spyOn(IsolatedLanes.prototype, "invoke");
    try {
      const result = await withOrgScope(orgId, () => tool.handler({}, call));
      expect(invoke.mock.calls.some(([id]) => id === "tool:cold")).toBe(true);
      expect(result).toMatchObject({ content: [{ type: "text", text: "running" }] });
      expect(machine.ops.filter((op) => op === "service.upload").length).toBeGreaterThan(1);
      expect(machine.cold).toEqual({ paths: 1024, total: 64 * 1024 * 1024, last: 1023 % 251 });
    } finally {
      invoke.mockRestore();
      endCall(call);
    }
  });

  it("delivers target stop to the running service without an ensure or a wake", async () => {
    const machine = await machineOf(owner);
    const deviceId = machine.deviceId;
    const conversationId = await conversation(owner.accountId, deviceId);
    expect(await action(owner, "run", { deviceId })).toEqual({
      status: 200,
      text: 'ok running {"op":"detect"}',
    });
    await withOrgScope(orgId, async () => {
      await db
        .updateTable("conversations")
        .set({ external_delivered_seq: 1 })
        .where("org_id", "=", orgId)
        .where("id", "=", conversationId)
        .execute();
      const messageId = randomUUID();
      const reader = appA().get(KernelDb);
      const log = appA().get(EventLog);
      const tx = appA().get(TransactionHost);
      const append = async (seq: number, type: AppendEvent["type"], payload: object) => {
        const [event] = await tx.run(() => log.appendIn(conversationId, [{ type, payload }]));
        expect(event?.seq).toBe(seq);
      };
      // Consume the outbox row in the click transaction so the live workers
      // cannot race the explicit delivery and retry below.
      const click = () =>
        tx.run(async () => {
          await stopInTx(reader, appA().get(OutboxService), log, orgId, conversationId);
          const row = await reader
            .deleteFrom("outbox")
            .where("org_id", "=", orgId)
            .where("job_name", "=", "external-stop")
            .where(sql<string>`data->>'conversationId'`, "=", conversationId)
            .executeTakeFirst();
          expect(row.numDeletedRows).toBe(1n);
        });
      await append(1, "external_user_message", {
        messageId,
        deliverySeq: 1,
        text: "first",
        interrupt: false,
      });
      await click();
      // A late completion of a different turn does not settle this stop.
      await append(2, "external_turn", { state: "ended", treeId: "tree", turnId: randomUUID() });
      machine.ops.length = 0;
      const stop = async (seq = 1) => {
        await reader
          .selectFrom("local_stop_intents")
          .select("message_seq")
          .where("org_id", "=", orgId)
          .where("conversation_id", "=", conversationId)
          .where("click_seq", "=", String(seq))
          .executeTakeFirstOrThrow();
        const result = await appA()
          .get(ExternalConversationsService)
          .deliver(
            { orgId, conversationId, call: "stop", seq },
            false,
            new AbortController().signal,
          );
        expect(result).toBeUndefined();
      };
      await stop();
      expect(machine.ops).toEqual(["service.status", "service.request"]);

      // A retry after this turn completed must not interrupt the next turn.
      await append(3, "external_message", {
        role: "assistant",
        messageId: randomUUID(),
        text: "working",
      });
      await click();
      await append(4, "external_turn", { state: "ended", treeId: "tree", turnId: messageId });
      const next = randomUUID();
      await append(5, "external_user_message", {
        interrupt: false,
        messageId: next,
        deliverySeq: 2,
        text: "next",
      });
      machine.ops.length = 0;
      await stop(3);
      expect(machine.ops).toEqual([]);
      // Clicks on the same input share a row. Replay the first click with
      // its own original intent, not the later click that superseded it.
      await reader
        .updateTable("local_stop_intents")
        .set({ click_seq: "1" })
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", conversationId)
        .where("message_seq", "=", "1")
        .execute();
      await stop();
      expect(machine.ops).toEqual([]);

      // A closed unsent claim is reclaimable. Only accepted and closed is terminal
      // when the daily display budget prevented the end event from being logged.
      const decision = randomUUID();
      await db
        .insertInto("device_host_decisions")
        .values({
          id: decision,
          org_id: orgId,
          account_id: owner.accountId,
          device_id: deviceId,
          conversation_id: conversationId,
          tree_id: "tree",
          turn_id: next,
          kind: "message",
          scope: "{}",
          decision: JSON.stringify({ outcome: "unsent" }),
          closed_at: new Date(),
        })
        .execute();
      const held = hold(machine, (body) => body.op === "service.status");
      await click();
      const inFlight = stop(5);
      try {
        await Promise.race([held.arrived, inFlight]);
        await db
          .updateTable("device_host_decisions")
          .set({ decision: JSON.stringify({ outcome: "accepted" }) })
          .where("org_id", "=", orgId)
          .where("id", "=", decision)
          .execute();
      } finally {
        held.release();
      }
      // The admission gate rejects this now-stale request. The isolated
      // target propagates that error, so the worker will retry the click.
      await expect(inFlight).rejects.toMatchObject({ code: "failed" });
      expect(machine.ops).toEqual(["service.status"]);
      machine.ops.length = 0;
      await stop(5);
      expect(machine.ops).toEqual([]);
      await append(6, "external_user_message", {
        interrupt: false,
        messageId: randomUUID(),
        deliverySeq: 3,
        text: "last",
      });

      await db
        .updateTable("device_instances")
        .set({ status: "suspended" })
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .execute();
      machine.ops.length = 0;
      await click();
      await stop(6);
      expect(machine.ops).toEqual([]);
    });
  });

  it("(a) starts the host service from the child and delivers a real event into the owner's conversation, on either replica", async () => {
    const started = await action(owner, "run", { deviceId: device.deviceId });
    expect(started).toEqual({ status: 200, text: 'ok running {"op":"detect"}' });
    expect(fakeHostServiceRunning(device.deviceId, keyOf(EXT))).toBe(true);
    expect(await placements(device.deviceId)).toEqual([
      expect.objectContaining({ extension: EXT, service: SVC, stop_owed_at: null }),
    ]);

    expect(await report(device.deviceId, 1, { write: own, id: "e1" })).toBe("stored");
    await waitFor(async () => (await cursorOf(device.deviceId)) === 1, 30_000, "seq 1 delivered");
    const [first] = await messages(own);
    expect(first).toMatch(new RegExp(`^pid:(\\d+) seq:1 account:${owner.accountId}$`));
    // the handler ran in a real child process, not in the kernel's
    const pid = Number(/^pid:(\d+)/.exec(first ?? "")?.[1]);
    expect(pid).not.toBe(process.pid);
    expect(childPids()).toContain(pid);
    expect((await eventRows(device.deviceId)).every((r) => r.delivered_at !== null)).toBe(true);

    // replica A's delivery worker paused: the events A stores are delivered by replica B, in one
    // of B's own children. A fetch A's worker had already started before the pause may still take
    // one more job, so the provider reports until an event lands on B (at most a few).
    const paused = appA().get(ServiceEventProcessor).worker;
    await paused.pause(true);
    let seq = 1;
    let onB: string | undefined;
    try {
      while (onB === undefined && seq < 5) {
        seq++;
        expect(await report(device.deviceId, seq, { write: own, id: `e${seq}` }, appA())).toBe(
          "stored",
        );
        await waitFor(async () => (await cursorOf(device.deviceId)) === seq, 30_000, `seq ${seq}`);
        const text = (await messages(own))[seq - 1] ?? "";
        expect(text).toMatch(new RegExp(`^pid:\\d+ seq:${seq} `));
        const by = rootOf.get(Number(/^pid:(\d+)/.exec(text)?.[1]));
        if (by?.startsWith(join(root, "app-1"))) onB = text;
      }
    } finally {
      await paused.resume();
    }
    expect(onB).toBeDefined();
    expect(rootOf.get(pid)).toBeDefined();
    expect((await eventRows(device.deviceId)).every((r) => r.delivered_at !== null)).toBe(true);
    cursor = seq;
  });

  it("(b) refuses a service handler's writes to any conversation but the owner's on that device", async () => {
    const other = await newMember();
    const theirs = await conversation(other.accountId, device.deviceId);
    const elsewhere = await conversation(owner.accountId, await bareDevice(owner));
    const deleted = await conversation(owner.accountId, device.deviceId);
    await db
      .updateTable("conversations")
      .set({ deleted_at: new Date() } as never)
      .where("id", "=", deleted)
      .execute();
    const before = (await messages(own)).length;
    const targets = { theirs, elsewhere, deleted };
    for (const [label, write] of Object.entries(targets)) {
      cursor++;
      expect(await report(device.deviceId, cursor, { write, log: own, id: label })).toBe("stored");
      const at = cursor;
      await waitFor(async () => (await cursorOf(device.deviceId)) === at, 30_000, label);
    }
    // each write was refused by the backend's live-row check, with its code, and nothing written
    expect((await messages(own)).slice(before)).toEqual([
      "refused:invalid_args",
      "refused:invalid_args",
      "refused:invalid_args",
    ]);
    for (const write of Object.values(targets)) expect(await messages(write)).toEqual([]);
    // the handler resolved (it recorded the refusal), so each event counts as delivered
    expect((await eventRows(device.deviceId)).every((r) => r.delivered_at !== null)).toBe(true);
  });

  it("(d) refuses another member's person, a handle the host did not issue for the call, and an unconfirmed grant", async () => {
    const other = await newMember();
    const ops = device.ops.length;
    // owner mismatch: another member's action names the owner's device
    expect(await action(other, "run", { deviceId: device.deviceId })).toEqual({
      status: 200,
      text: "ensure refused:not_personal_device",
    });
    // a person handle kept from an earlier invocation, and a copy of this invocation's handle:
    // neither is the handle the host issued for this call (the child maps neither to a reference)
    expect(await action(owner, "kept", { deviceId: device.deviceId })).toEqual({
      status: 200,
      text: "ensure refused:invalid_request",
    });
    expect(await action(owner, "forged", { deviceId: device.deviceId })).toEqual({
      status: 200,
      text: "ensure refused:invalid_request",
    });
    // nothing reached the machine
    expect(device.ops.length).toBe(ops);

    // A full run can legitimately reach the machine during ensure and lose authority
    // before request. Start first so each probe has exactly one device operation.
    const run = () => action(owner, "run", { deviceId: device.deviceId });
    const probe = () => action(owner, "request", { deviceId: device.deviceId });
    const running = { status: 200, text: 'ok running {"op":"detect"}' };
    const answered = { status: 200, text: 'ok {"op":"detect"}' };
    expect(await run()).toEqual(running);
    expect(await probe()).toEqual(answered);
    const before = device.ops.length;
    const denied = { status: 502, text: "ui.action_failed" };
    const epochs = appA().get(ExtensionHost)["grantEpoch"];
    await raw.connection().execute(async (conn) => {
      await sql`BEGIN`.execute(conn);
      await sql`LOCK TABLE capybara.extension_grant_epoch IN ACCESS EXCLUSIVE MODE`.execute(conn);
      try {
        await waitFor(
          async () => {
            // While the cached epoch is fresh a request can still succeed legitimately.
            if (epochs.fresh() !== undefined) return false;
            const result = await probe();
            expect(device.ops.length).toBe(before);
            if (result.status === 200) {
              expect(result.text).toBe("request refused:refused");
              return false;
            }
            expect(result).toEqual(denied);
            return true;
          },
          30_000,
          "the action refused before the handler while the grant epoch is unreadable",
        );
        expect(await probe()).toEqual(denied);
        expect(device.ops.length).toBe(before);
      } finally {
        await sql`ROLLBACK`.execute(conn);
      }
    });
    await waitFor(async () => epochs.fresh() !== undefined, 30_000, "grant epoch readable again");
    expect(await probe()).toEqual(answered);
    expect(await run()).toEqual(running);
  });

  /*
   * (e) What a person sees when the start waits on their consent at the machine. The isolated UI
   * action is cut at UI_CALL_TIMEOUT_MS (nothing is detached in the child); the kernel's backend
   * call is not cancelled and may still finish. Observed (asserted below):
   * - The page action is cut after about 5 s while the machine still waits for the owner's answer;
   *   the person sees no outcome of the start from that action. The person handle's deadline is the
   *   same limit, so the cut shows either as 504 `ui.timeout` (the kernel cuts the action) or as the
   *   child's own answer `ensure refused:refused` (its host call hit the deadline first): both seen.
   * - While the machine waits, the next page load sees the start `waiting` in `personalDevices`'
   *   `hostServiceStarts`.
   * - The owner denies: the backend's start ends refused (`host_consent_missing`), nothing runs,
   *   the placement row written before the machine was asked is removed, and the start shows as
   *   `denied`.
   * - A later attempt sends a new start to the machine (a new consent prompt there): the recorded
   *   denial is shown, never used to refuse. With the machine still refusing, the action answers
   *   at once with `host_consent_missing`.
   * - The owner allows after the action's limit: that action is cut again, but the backend
   *   finishes the start and the service runs. The next page load sees it: `personalDevices` lists
   *   the device (online, host services on, the start `running`) and the next action answers
   *   `ok running` at once. That
   *   action sends the machine another start, which it answers from the running service.
   */
  it("(e) cuts an action whose start waits on the owner's consent; the backend may still finish", async () => {
    const person = await newMember();
    const m = await machineOf(person, EXT, { consent: false });
    const run = () => action(person, "run", { deviceId: m.deviceId });
    const starts = () => m.ops.filter((op) => op === "host.start").length;
    const startsSeen = async () => {
      const seen = await action(person, "devices", {});
      expect(seen.status).toBe(200);
      return (JSON.parse(seen.text) as PersonalDeviceView[]).find((d) => d.deviceId === m.deviceId)
        ?.hostServiceStarts;
    };
    // the two forms of the cut at UI_CALL_TIMEOUT_MS (see above)
    const CUT = { status: 504, text: "ui.timeout" };
    const CHILD_CUT = { status: 200, text: "ensure refused:refused" };

    // 1. the owner is asked at the machine and does not answer within the action's limit
    let held = hold(m, hostStart);
    const t0 = performance.now();
    const first = await run();
    const firstMs = Math.round(performance.now() - t0);
    await held.arrived;
    expect([CUT, CHILD_CUT]).toContainEqual(first);
    expect(firstMs).toBeGreaterThanOrEqual(UI_CALL_TIMEOUT_MS - 100);
    // the next page load sees the start waiting at the machine
    expect(await startsSeen()).toEqual([
      { service: SVC, state: "waiting", version: null, at: expect.any(String) },
    ]);
    // the owner then denies: the backend's start ends refused, nothing runs
    held.release();
    await waitFor(
      async () =>
        logLines.some(
          (l) => l.includes("Host service refused for consent") && l.includes(m.deviceId),
        ),
      30_000,
      "the denied start ended",
    );
    expect(fakeHostServiceRunning(m.deviceId, keyOf(EXT))).toBe(false);
    // the intent row of the denied start goes with the refusal
    await waitFor(
      async () => (await placements(m.deviceId)).length === 0,
      30_000,
      "the denied start's placement removed",
    );
    expect(await startsSeen()).toEqual([
      { service: SVC, state: "denied", version: null, at: expect.any(String) },
    ]);

    // 2. a later attempt asks the machine again (a new prompt); the machine still refuses
    const asked = starts();
    expect(await run()).toEqual({ status: 200, text: "ensure refused:host_consent_missing" });
    expect(starts()).toBe(asked + 1);
    expect(await placements(m.deviceId)).toEqual([]);

    // 3. asked again and allowed only after the action's limit: the action is cut, the backend's
    // start completes and the service runs
    held = hold(m, hostStart);
    const third = await run();
    await held.arrived;
    expect([CUT, CHILD_CUT]).toContainEqual(third);
    setFakeHostConsent(m.deviceId, keyOf(EXT), true);
    held.release();
    await waitFor(
      async () => fakeHostServiceRunning(m.deviceId, keyOf(EXT)),
      30_000,
      "the backend finished the start",
    );
    await waitFor(
      async () => (await placements(m.deviceId)).length === 1,
      30_000,
      "the placement recorded",
    );
    // the next page load: the person's devices, then the same action finds it running
    const devices = await action(person, "devices", {});
    expect(devices.status).toBe(200);
    expect(JSON.parse(devices.text)).toEqual([
      expect.objectContaining({
        deviceId: m.deviceId,
        online: true,
        hostServices: true,
        lastSeenAt: expect.any(String),
        hostServiceStarts: [
          {
            service: SVC,
            state: "running",
            version: "1.0.0",
            at: expect.any(String),
          },
        ],
      }),
    ]);
    const asked2 = starts();
    expect(await run()).toEqual({ status: 200, text: 'ok running {"op":"detect"}' });
    expect(starts()).toBe(asked2 + 1);
  });

  /*
   * (c) Revocation mid-call. Observed (and asserted): the delivery in flight when the revocation
   * commits fails and is retried (its cursor does not move on that attempt); its handler's write,
   * admitted before the revocation and waiting in PostgreSQL, commits in some runs and is rolled
   * back in others; the retry finds
   * the handler registration withdrawn and drops the event, logged as dropped for the revocation,
   * marking it delivered without calling the child. Later events are dropped the same way. The
   * owed host stop is delivered to the machine (at once when connected, on reconnect otherwise).
   */
  it("(c) host key revoked mid-delivery: host calls refused, the pending event retried then dropped, the stop delivered", async () => {
    const m = await machineOf(owner, EXT_B);
    const convB = await conversation(owner.accountId, m.deviceId, EXT_B);
    // only local-agents may send host requests: this copy's start runs, its request is refused
    expect(await action(owner, "run", { deviceId: m.deviceId }, appA(), EXT_B)).toEqual({
      status: 200,
      text: "request refused:invalid_request",
    });
    expect(fakeHostServiceRunning(m.deviceId, keyOf(EXT_B))).toBe(true);
    expect(await report(m.deviceId, 1, { write: convB, id: "b1" }, appA(), EXT_B)).toBe("stored");
    await waitFor(async () => (await cursorOf(m.deviceId)) === 1, 30_000, "b1 delivered");
    expect(await messages(convB)).toHaveLength(1);

    await whileWriteHeld(
      convB,
      () => report(m.deviceId, 2, { write: convB, id: "b2" }, appB(), EXT_B),
      () =>
        asPlatform("revoke the host key", () =>
          appA().get(ExtensionRevocations).revokeKeys(revisionB, [HOST_KEY], { accountId: null }),
        ).then(() => {}),
    );
    await waitFor(async () => deliveryLines(m.deviceId, FAILED).length > 0, 60_000, "b2 failed");
    expect(deliveryLines(m.deviceId, FAILED)[0]).toContain('"attempt":1');
    await waitFor(async () => deliveryLines(m.deviceId, DROPPED).length > 0, 60_000, "b2 dropped");
    expect(deliveryLines(m.deviceId, NO_HANDLER)).toEqual([]);
    // the drop is logged before its cursor move commits
    await waitFor(async () => (await cursorOf(m.deviceId)) === 2, 30_000, "b2 marked delivered");
    // the write admitted before the revocation and waiting in PostgreSQL either commits or is
    // rolled back with the withdrawn session (both observed); nothing is written after it
    const held = (await messages(convB)).length;
    expect([1, 2]).toContain(held);
    // an event after the revocation never reaches the child
    expect(await report(m.deviceId, 3, { write: convB, id: "b3" }, appA(), EXT_B)).toBe("stored");
    await waitFor(async () => (await cursorOf(m.deviceId)) === 3, 30_000, "b3 dropped");
    expect(await messages(convB)).toHaveLength(held);
    // the stop is owed and delivered to the connected machine
    await waitFor(async () => !fakeHostServiceRunning(m.deviceId, keyOf(EXT_B)), 30_000, "stopped");
    await waitFor(
      async () => (await placements(m.deviceId)).length === 0,
      30_000,
      "placement gone",
    );
    expect(m.ops).toContain("service.stopHost");
    // a later host call from the child is refused, on either replica, and reaches no machine
    const ops = m.ops.length;
    for (const app of apps) {
      // the revision's own ctx.deviceAccess withdrew the host methods: only `refused` crosses
      expect(await action(owner, "run", { deviceId: m.deviceId }, app, EXT_B)).toEqual({
        status: 200,
        text: "ensure refused:refused",
      });
    }
    expect(m.ops.slice(ops).filter((op) => op === "host.start")).toEqual([]);
    expect(fakeHostServiceRunning(m.deviceId, keyOf(EXT_B))).toBe(false);
  });

  it("(c) device realm revoked mid-delivery while the machine is away: refused, retried, and the stop delivered on reconnect", async () => {
    expect(fakeHostServiceRunning(device.deviceId, keyOf(EXT))).toBe(true);
    // the machine goes away: its lane is unreachable
    await device.socket?.close();
    await waitFor(
      async () => (await redis.get(deviceLeaseKey(device.deviceId))) === null,
      30_000,
      "lease released",
    );
    cursor++;
    const held = cursor;
    await whileWriteHeld(
      own,
      () => report(device.deviceId, held, { write: own, id: "held" }),
      async () => {
        await asPlatform("revoke the device realm", () =>
          appB()
            .get(ExtensionRevocations)
            .revokeKeys(revisionA, [fullAccessKey("device")], { accountId: null }),
        );
        // the stop is owed in the revocation's transaction; it cannot reach the machine yet
        expect(await placements(device.deviceId)).toEqual([
          expect.objectContaining({ extension: EXT, stop_owed_at: expect.any(Date) }),
        ]);
      },
    );
    await waitFor(
      async () => deliveryLines(device.deviceId, FAILED).length > 0,
      60_000,
      "the held delivery failed",
    );
    await waitFor(
      async () => (await cursorOf(device.deviceId)) === held,
      60_000,
      "the retry dropped it",
    );
    expect(deliveryLines(device.deviceId, DROPPED).length).toBeGreaterThan(0);
    expect(deliveryLines(device.deviceId, NO_HANDLER)).toEqual([]);
    expect(fakeHostServiceRunning(device.deviceId, keyOf(EXT))).toBe(true);
    // the child's host calls are refused on both replicas
    for (const app of apps) {
      expect(await action(owner, "run", { deviceId: device.deviceId }, app)).toEqual({
        status: 200,
        text: "ensure refused:refused",
      });
    }
    // the machine comes back: the owed stop is delivered to it
    const ops = device.ops.length;
    await connect(device, appB());
    await waitFor(
      async () => !fakeHostServiceRunning(device.deviceId, keyOf(EXT)),
      30_000,
      "stopped on reconnect",
    );
    await waitFor(async () => (await placements(device.deviceId)).length === 0, 30_000, "gone");
    expect(device.ops.slice(ops)).toContain("service.stopHost");
    expect(device.ops.slice(ops)).not.toContain("host.start");
  });
});
