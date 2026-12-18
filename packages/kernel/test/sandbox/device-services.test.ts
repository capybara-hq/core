import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DeviceAccessError,
  type DeviceProvider,
  DeviceReplacementRequiredError,
  DeviceRequestNotSentError,
  type DeviceServiceSpec,
  SandboxGoneError,
  SandboxOperationOutcomeUnknownError,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type KernelConfig, KernelConfigSchema } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { XactLock } from "../../src/infra/database/xact-lock.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { accountAuthority, WORKER_AUTHORITY } from "../../src/sandbox/device-call-authority.js";
import type { DeviceProjectReach } from "../../src/sandbox/device-sandbox.js";
import { DeviceServices } from "../../src/sandbox/device-services.js";
import { PermissionAuthorityEpochStore } from "../../src/sandbox/permission-authority-epochs.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import type { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import type { SandboxService } from "../../src/sandbox/sandbox.service.js";
import type { SandboxUseContext } from "../../src/sandbox/use-context.js";
import {
  createFakeSandbox,
  fakeSandboxState,
  fakeServiceRunning,
  fakeServiceStarts,
  fakeServiceStateDir,
  fakeWorkspaceDir,
  readFakeSandboxLimits,
  readFakeSandboxOps,
} from "../fixtures/plugins/device-fake/index.js";
import { fakeNetwork } from "../fixtures/plugins/device-fake/v2.js";
import { truncateTables } from "../helpers/db.js";
import { sandboxServiceFor, seedDevice } from "../helpers/sandbox.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

/**
 * Device services (browser use spec §5): one long-lived named process per device with its own
 * state directory, started and reached through the kernel's `DeviceServices`, and the stream hold
 * (`SandboxService.holdForStream`) that keeps a device from idling while a viewer is open.
 */

let pgc: TestContainer;
let rdc: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let config: KernelConfig;
let root: string;
let rootB: string;
let seed: Awaited<ReturnType<typeof seedConversation>>;
let deviceId: string;
let provider: DeviceProvider;
let providerB: DeviceProvider;
let echo: Uint8Array;

const signal = () => AbortSignal.timeout(30_000);
const DAY = 24 * 3600_000;
const text = (s: string) => new TextEncoder().encode(s);

/** The providers on in the org (both unless a test switches device-fake off). */
let onInOrg: string[];

/**
 * A short lease TTL (renewals every 500 ms), so a hold notices that it must yield within about
 * half a second; the tests wait for its signal, never for a fixed time.
 */
const service = (recordDestruction = vi.fn(async () => {})): SandboxService =>
  sandboxServiceFor({
    db,
    redis,
    providers: () => [
      { plugin: "device-fake", version: "1.0.0", impl: provider },
      { plugin: "device-fake-b", version: "1.0.0", impl: providerB },
    ],
    onInOrg: () => onInOrg,
    config: () => config,
    log: {},
    operationIntents: { recordDestruction },
    lockPollMs: 20,
    lockTtlMs: 1_500,
  });

/** Resolves once `s` aborts. */
const aborted = (s: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (s.aborted) resolve();
    else s.addEventListener("abort", () => resolve(), { once: true });
  });

const MIN = 60_000;

const spec = (): DeviceServiceSpec => ({
  name: "fake-ext.echo",
  runtime: "node",
  entry: "echo.mjs",
  args: [],
  files: { "echo.mjs": echo, "data/note.txt": text("note") },
});

/** The owner's panel authority (a loopback refresh is the panel's or its narrow job's). */
const owner = () => accountAuthority({ accountId: seed.accountId, conversationId: null });
const use = (device = deviceId): SandboxUseContext => ({
  orgId: seed.orgId,
  deviceId: device,
  holderConversationId: seed.conversationId,
  actor: { accountId: seed.accountId, conversationId: seed.conversationId },
});

const row = (device = deviceId) =>
  db.selectFrom("device_instances").selectAll().where("device_id", "=", device).executeTakeFirst();

const instanceId = async (): Promise<string> => {
  const r = await row();
  if (!r?.handle) throw new Error("no instance");
  return (r.handle as { id: string }).id;
};

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis({ shared: true })]);
  await migrate(pgc.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  redis = new Redis(rdc.url);
  echo = new Uint8Array(
    await readFile(
      fileURLToPath(new URL("../fixtures/services/echo-service.mjs", import.meta.url)),
    ),
  );
});

let svc: SandboxService;
let services: DeviceServices;
let locks: LockService;
/** Whether the stubbed device's ceilings allow running outside the sandbox. */
let reach: DeviceProjectReach | undefined;
let afterAdmission: (() => Promise<void>) | undefined;
let publishNarrowing: () => Promise<void>;

afterAll(async () => {
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rdc?.stop()]);
  if (root) await rm(root, { recursive: true, force: true });
  if (rootB) await rm(rootB, { recursive: true, force: true });
});

beforeEach(async () => {
  await redis.flushdb();
  // stop the services an earlier test left running (destroy kills them), then drop the roots
  if (root) {
    for (const r of await db.selectFrom("device_instances").selectAll().execute())
      if (r.handle) await provider.destroy(r.handle as { id: string }, signal(), null);
    await rm(root, { recursive: true, force: true });
  }
  if (rootB) await rm(rootB, { recursive: true, force: true });
  await truncateTables(
    raw,
    "capybara.device_instances, capybara.devices, capybara.accounts, capybara.orgs",
  );
  root = await mkdtemp(join(tmpdir(), "cap-device-services-"));
  rootB = await mkdtemp(join(tmpdir(), "cap-device-services-b-"));
  provider = createFakeSandbox(root);
  onInOrg = ["device-fake", "device-fake-b"];
  providerB = createFakeSandbox(rootB, { services: false });
  config = KernelConfigSchema.parse({
    db: { url: pgc.url },
    redis: { url: rdc.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
  });
  seed = await seedConversation(raw);
  deviceId = await seedDevice(raw, seed.orgId, seed.accountId);
  svc = service();
  locks = new LockService(redis, createLogger("error"));

  reach = undefined;
  const facts = {
    deviceSandboxFacts: async () => ({
      box: {
        projectReach: reach,
        outsideSandbox: false,
        loopbackPorts: false,
        layer: { outsideSandbox: "org" },
      },
      support: null,
    }),
  } as unknown as Pick<PermissionFacts, "deviceSandboxFacts">;
  const host = new TransactionHost(raw, createLogger("error"));
  const authorityDb = new KernelDb(raw, host);
  const authority = new PermissionAuthorityLock(authorityDb, host, new XactLock(authorityDb, host));
  const epochs = new PermissionAuthorityEpochStore(authorityDb, host, authority);
  afterAdmission = undefined;
  publishNarrowing = () =>
    host.run(
      async () => {
        const subject = { orgId: seed.orgId };
        await authority.acquire(subject, { kind: "write", level: "org" });
        const current = await epochs.readLocked(subject);
        await epochs.bumpLocked("org", seed.orgId, current.org ?? 0);
        reach = "workspace";
      },
      { propagation: "requires_new" },
    );
  services = new DeviceServices(
    svc,

    locks,
    facts,
    {
      async run(fn, options) {
        const answer = await host.run(fn, options);
        const completed = afterAdmission;
        afterAdmission = undefined;
        await completed?.();
        return answer;
      },
    },
    authority,
    epochs,
    { assertCurrent: async () => {} },
  );
});

describe("replacement on retained files", () => {
  it.each(["gone", "unverified", "unverified after a pending resume"] as const)(
    "replaces a suspended instance after %s without losing its files",
    async (state) => {
      const record = vi.fn(async () => {});
      svc = service(record);
      await svc.ensureRunning(use(), signal());
      const original = await row();
      const id = await instanceId();
      await writeFile(join(fakeWorkspaceDir(root, id), "kept"), "hello");
      await svc.suspendIdle(new Date(Date.now() + DAY));
      expect((await row())?.status).toBe("suspended");
      const suspend = vi.spyOn(provider, "suspend");
      const historical = state === "unverified after a pending resume";
      if (historical) {
        const stale = { mode: "sandbox", network: { kind: "open-public", hosts: [] } };
        const limits = { ...stale, pending: stale, unapplied: stale, networkGeneration: 0 };
        await sql`UPDATE capybara.device_instances SET instance_limits = ${JSON.stringify(limits)}::jsonb WHERE device_id = ${deviceId}`.execute(
          raw,
        );
      }
      let resumeLimits: unknown;
      const resume = vi.spyOn(provider, "resume").mockImplementationOnce(async () => {
        resumeLimits = (await row())?.instance_limits;
        return "gone";
      });
      const create = vi.spyOn(provider, "create");
      if (state !== "gone") {
        vi.spyOn(provider, "destroy").mockRejectedValueOnce(
          new DeviceReplacementRequiredError("pause uncertain"),
        );
        create.mockRejectedValueOnce(new DeviceRequestNotSentError("clock fence"));
        await expect(svc.ensureRunning(use(), signal())).rejects.toMatchObject({
          code: "sandbox.busy",
        });
        expect(await row()).toMatchObject({
          fs_status: "ready",
          fs_handle: original?.fs_handle,
          status: "creating",
          handle: null,
          instance_limits: null,
        });
        expect(record).not.toHaveBeenCalled();
      }
      await svc.ensureRunning(use(), signal());
      expect(resume).toHaveBeenCalledOnce();
      if (historical) {
        expect(suspend).toHaveBeenCalledOnce();
        expect(resumeLimits).toEqual({
          pending: { mode: "sandbox", network: { kind: "allowlist", hosts: [] } },
        });
      }
      expect(create).toHaveBeenCalledTimes(state !== "gone" ? 2 : 1);
      expect(await row()).toMatchObject({
        fs_status: "ready",
        fs_handle: original?.fs_handle,
        status: "running",
      });
      expect(await readFile(join(fakeWorkspaceDir(root, await instanceId()), "kept"), "utf8")).toBe(
        "hello",
      );
      const notice = await redis.get(`capk:sandbox-notice:${deviceId}:${seed.conversationId}`);
      expect(JSON.parse(notice ?? "null")).toMatchObject({ restarted: true, filesReset: false });
      if (state !== "gone") {
        expect(record).not.toHaveBeenCalled();
        const first = create.mock.calls[0]?.[0];
        const second = create.mock.calls[1]?.[0];
        expect(first?.fileSystem).toEqual(original?.fs_handle);
        expect(second?.fileSystem).toEqual(original?.fs_handle);
        expect(second?.fence.token).toBeGreaterThan(first?.fence.token ?? Infinity);
      }
    },
  );

  it("refuses an ordinary destroy when pause is unverified", async () => {
    const record = vi.fn(async () => {});
    svc = service(record);
    await svc.ensureRunning(use(), signal());
    const original = await row();
    const destroyFiles = vi.spyOn(provider, "destroyFileSystem");
    vi.spyOn(provider, "destroy").mockRejectedValueOnce(
      new DeviceReplacementRequiredError("unverified pause"),
    );
    await expect(svc.destroyDevice(deviceId)).rejects.toThrow("unverified pause");
    expect(record).not.toHaveBeenCalled();
    expect(destroyFiles).not.toHaveBeenCalled();
    expect((await row())?.fs_handle).toEqual(original?.fs_handle);
  });

  it("rebuilds after a running instance disappears without replaying uncertain work", async () => {
    const record = vi.fn(async () => {});
    svc = service(record);
    await svc.ensureRunning(use(), signal());
    const id = await instanceId();
    await writeFile(join(fakeWorkspaceDir(root, id), "kept"), "yes");
    vi.spyOn(provider, "destroy").mockRejectedValueOnce(
      new DeviceReplacementRequiredError("uncertain"),
    );
    const op = vi.fn(async () => {
      throw new SandboxOperationOutcomeUnknownError("uncertain result", {
        cause: new SandboxGoneError("gone"),
      });
    });
    await expect(svc.withDeviceServices(use(), () => {}, op, signal())).rejects.toThrow(
      "uncertain result",
    );
    expect(op).toHaveBeenCalledOnce();
    expect(record).not.toHaveBeenCalled();
    expect(await instanceId()).not.toBe(id);
    expect(await readFile(join(fakeWorkspaceDir(root, await instanceId()), "kept"), "utf8")).toBe(
      "yes",
    );
  });
});
describe("device services", () => {
  it("ensure starts the echo service once", async () => {
    const first = await services.ensure(use(), spec(), signal());
    const second = await services.ensure(use(), spec(), signal());
    expect(first.state).toBe("running");
    expect(first.name).toBe("fake-ext.echo");
    expect(second).toEqual(first);
    expect(await fakeServiceStarts(root)).toBe(1);
  });

  it("request round-trips through the service socket", async () => {
    await services.ensure(use(), spec(), signal());
    const answer = await services.request(use(), "fake-ext.echo", text("ping"), 5_000, signal());
    expect(new TextDecoder().decode(answer)).toBe("ping");
  });

  it("does not open a device call if the machine ceiling narrowed before final admission", async () => {
    const dispatch = vi.fn(async () => "opened");
    await services.ensure(use(), spec(), signal());
    const h = await svc.holdForStream(deviceId, seed.orgId, signal());
    try {
      afterAdmission = publishNarrowing;
      await expect(
        services.withConfirmedReach(
          seed.orgId,
          deviceId,
          spec().name,
          h.h,
          h.p,
          h.signal,
          dispatch,
        ),
      ).rejects.toThrow("Device service authority changed");
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      await h.release();
    }
  });

  it("files are written into the service state dir, not the project root", async () => {
    await services.ensure(use(), spec(), signal());
    const id = await instanceId();
    const state = fakeServiceStateDir(root, id, "fake-ext.echo");
    expect(await readFile(join(state, "data/note.txt"), "utf8")).toBe("note");
    expect(existsSync(join(state, "echo.mjs"))).toBe(true);
    // the service itself wrote into the directory its environment named
    expect(existsSync(join(state, "started"))).toBe(true);
    const workspace = fakeWorkspaceDir(root, id);
    expect(state.startsWith(`${workspace}/`)).toBe(false);
    expect(existsSync(join(workspace, "echo.mjs"))).toBe(false);
  });

  it("provider without ensureService throws capability_missing", async () => {
    const other = await seedDevice(raw, seed.orgId, seed.accountId, "device-fake-b");
    const err = await services.ensure(use(other), spec(), signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeviceAccessError);
    expect((err as DeviceAccessError).code).toBe("capability_missing");
    // refused before any instance was made for it
    expect(await row(other)).toBeUndefined();
  });

  it("stop ends the service and never resumes a suspended instance", async () => {
    await services.ensure(use(), spec(), signal());
    const id = await instanceId();
    await services.stop(use(), "fake-ext.echo", signal());
    expect(await fakeServiceRunning(root, id, "fake-ext.echo")).toBe(false);
    await expect(
      services.request(use(), "fake-ext.echo", text("ping"), 5_000, signal()),
    ).rejects.toThrow(/not running/);
    expect(await svc.suspendIdle(new Date(Date.now() + DAY))).toBe(1);
    await services.stop(use(), "fake-ext.echo", signal());
    expect(await fakeSandboxState(root, id)).toBe("suspended");
  });

  it("an invalid service name is refused before the device is used", async () => {
    await expect(services.ensure(use(), { ...spec(), name: "Bad Name" }, signal())).rejects.toThrow(
      /service id/,
    );
    expect(await row()).toBeUndefined();
  });

  it("a bare service name without its extension is refused before the device is used", async () => {
    await expect(services.ensure(use(), { ...spec(), name: "echo" }, signal())).rejects.toThrow(
      /service id/,
    );
    await expect(services.request(use(), "echo", text("ping"), 5_000, signal())).rejects.toThrow(
      /service id/,
    );
    expect(await row()).toBeUndefined();
  });

  it("a spec whose files or env would change what runs is refused before the device is used", async () => {
    const bad: [Partial<DeviceServiceSpec>, RegExp][] = [
      [{ files: { ...spec().files, "../escape.mjs": text("x") } }, /"\.\." segment/],
      [{ files: { ...spec().files, "/abs.mjs": text("x") } }, /is absolute/],
      [{ files: { ...spec().files, "a\\b.mjs": text("x") } }, /backslash/],
      [{ files: { ...spec().files, "a\0b": text("x") } }, /NUL/],
      [{ entry: "../echo.mjs" }, /"\.\." segment/],
      [{ entry: "missing.mjs" }, /not one of the files/],
      [{ env: { NODE_OPTIONS: "--require /tmp/x.js" } }, /NODE_OPTIONS may not be set/],
      [{ env: { LD_PRELOAD: "/tmp/x.so" } }, /LD_PRELOAD may not be set/],
      [{ env: { DYLD_INSERT_LIBRARIES: "/tmp/x" } }, /may not be set/],
      [{ env: { CAPYBARA_SERVICE_SOCKET: "/tmp/s" } }, /may not be set/],
      [{ env: { https_proxy: "http://evil" } }, /may not be set/],
      [{ env: { PATH: "/tmp/evil:/usr/bin" } }, /PATH may not be set/],
      [{ env: { NODE_EXTRA_CA_CERTS: "/tmp/ca.pem" } }, /NODE_EXTRA_CA_CERTS may not be set/],
      [{ env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } }, /may not be set/],
      [{ env: { SSL_CERT_FILE: "/tmp/ca.pem" } }, /SSL_CERT_FILE may not be set/],
      [{ env: { SSL_CERT_DIR: "/tmp/ca" } }, /SSL_CERT_DIR may not be set/],
      [{ env: { OPENSSL_CONF: "/tmp/openssl.cnf" } }, /OPENSSL_CONF may not be set/],
      [{ env: { openssl_engines: "/tmp/engines" } }, /openssl_engines may not be set/],
    ];
    for (const [over, message] of bad) {
      await expect(services.ensure(use(), { ...spec(), ...over }, signal())).rejects.toThrow(
        message,
      );
    }
    expect(await row()).toBeUndefined();
  });

  it("an ifRunning ensure never starts a stopped service and keeps a running one", async () => {
    const stopped = await services.ensure(use(), spec(), signal(), { ifRunning: true });
    expect(stopped).toMatchObject({ name: "fake-ext.echo", state: "stopped", startedAt: null });
    // the provider's state directory (the fake's sits in the device's files: `.svc/<name>`)
    expect(stopped.stateDir).toMatch(/\/\.svc\/fake-ext\.echo$/);
    const want = fakeServiceStateDir(root, await instanceId(), "fake-ext.echo");
    expect(stopped.stateDir.endsWith(want.slice(root.length))).toBe(true);
    expect(await fakeServiceStarts(root)).toBe(0);
    const started = await services.ensure(use(), spec(), signal());
    expect(await services.ensure(use(), spec(), signal(), { ifRunning: true })).toEqual(started);
    expect(await services.refresh(use(), "fake-ext.echo", signal())).toEqual(started);
    expect(await fakeServiceStarts(root)).toBe(1);
  });

  it("every ifRunning ensure sends the provider the name-only spec", async () => {
    const seen: { spec: DeviceServiceSpec; ifRunning: boolean }[] = [];
    const ensure = provider.ensureService?.bind(provider);
    if (!ensure) throw new Error("device-fake has services");
    provider.ensureService = async (h, spec, opts, sig) => {
      seen.push({ spec, ifRunning: opts?.ifRunning === true });
      return ensure(h, spec, opts, sig);
    };
    const nameOnly = { name: "fake-ext.echo", runtime: "node", entry: "", args: [], files: {} };
    await services.ensure(use(), spec(), signal(), { ifRunning: true });
    await services.ensure(use(), spec(), signal());
    await services.refresh(use(), "fake-ext.echo", signal());
    // refresh of a running service with nothing to apply: one ifRunning ensure
    expect(seen.map((c) => c.ifRunning)).toEqual([true, false, true]);
    expect(seen[0]?.spec).toEqual(nameOnly);
    expect(seen[1]?.spec).toEqual(spec());
    expect(seen[2]?.spec).toEqual(nameOnly);
  });

  it("sends only baseline rules even with an active loopback grant", async () => {
    await sql`INSERT INTO capybara.device_loopback_grants
        (id, org_id, device_id, service_id, conversation_id, port, source, expires_at)
        VALUES (${randomUUID()}, ${seed.orgId}, ${deviceId}, 'fake-ext.echo', ${seed.conversationId},
          3999, 'owner-panel', now() + interval '1 hour')`.execute(raw);
    const ensure = vi.spyOn(provider, "ensureService");
    await services.ensure(use(), spec(), signal());
    await services.refreshLoopback(seed.orgId, deviceId, "fake-ext.echo", signal(), owner());
    expect(ensure.mock.calls).toHaveLength(2);
    for (const [, , opts] of ensure.mock.calls) {
      expect(opts).not.toHaveProperty("loopbackPorts");
      expect(opts.rules).toEqual({
        writeRoots: "instance",
        privateHosts: [],
        publicNetwork: expect.anything(),
      });
    }
  });
});

describe("refresh after an allowlist change", () => {
  beforeEach(() => {
    config.devices.network = { mode: "open" };
  });
  const setHosts = (hosts: string[]) =>
    sql`UPDATE capybara.orgs SET settings = ${JSON.stringify({
      outsideSandbox: "off",
      deviceNetwork: { hosts },
    })}::jsonb WHERE id = ${seed.orgId}`.execute(raw);
  const updates = async () => (await readFakeSandboxOps(root)).filter((o) => o[0] === "stat");
  const appliedNetwork = async () =>
    fakeNetwork(root, await instanceId()) as { allowlist: string[] };
  const hold = () => svc.holdForStream(deviceId, seed.orgId, signal());

  it.each(["use", "refresh"])(
    "quarantines an open instance without allowlist support on %s",
    async (path) => {
      provider.declarations.egressAllowlist = false;
      await open();
      await services.ensure(use(), spec(), signal());
      const id = await instanceId();
      await setHosts([]);
      await expect(
        path === "use"
          ? services.ensure(use(), spec(), signal())
          : services.refresh(use(), spec().name, signal()),
      ).rejects.toMatchObject({ code: "device.provider_no_allowlist" });
      expect(await fakeSandboxState(root, id)).toBe("suspended");
      expect((await row())?.status).toBe("suspended");
      await expect(svc.ensureRunning(use(), signal())).rejects.toMatchObject({
        code: "device.provider_no_allowlist",
      });
      expect(await fakeSandboxState(root, id)).toBe("suspended");
    },
  );

  it.each(["failure", "abort"])(
    "records pending before narrowing and suspends on %s",
    async (kind) => {
      await setHosts(["example.com"]);
      await services.ensure(use(), spec(), signal());
      const before = await row();
      const id = await instanceId();
      await setHosts([]);
      const ac = new AbortController();
      const seen: { fence?: number; generation?: number; limits?: unknown } = {};
      vi.spyOn(provider, "stat").mockImplementationOnce(async (h, _args, sig) => {
        const current = await row();
        Object.assign(seen, {
          fence: h.networkFence?.token,
          generation: current?.generation,
          limits: current?.instance_limits,
        });
        if (kind === "abort") {
          ac.abort(new Error("abort narrowing"));
          sig.throwIfAborted();
        }
        throw new Error("failed narrowing");
      });
      await expect(
        kind === "abort"
          ? svc.ensureRunning(use(), ac.signal)
          : services.refresh(use(), spec().name, signal()),
      ).rejects.toThrow();
      const after = await row();
      expect(seen).toMatchObject({
        fence: expect.any(Number),
        generation: seen.fence,
        limits: { pending: { network: { kind: "allowlist" } } },
      });
      expect(seen.limits).toMatchObject({
        ...(before?.instance_limits as object),
        pending: expect.anything(),
      });
      expect(after?.status).toBe("suspended");
      expect(after?.instance_limits).toBeNull();
      expect(await fakeSandboxState(root, id)).toBe("suspended");
      const resume = vi.spyOn(provider, "resume");
      await svc.ensureRunning(use(), signal());
      expect(resume.mock.calls[0]?.[0].networkFence?.token).toBeGreaterThan(after?.generation ?? 0);
      expect((await row())?.instance_limits).not.toHaveProperty("pending");
    },
  );

  it("uses committed generations for service calls and ignores a provider-supplied fence", async () => {
    await setHosts(["example.com"]);
    const create = provider.create.bind(provider);
    provider.create = async (args) => ({
      ...(await create(args)),
      networkFence: { token: 99999999 },
    });
    const ensure = vi.spyOn(provider, "ensureService");
    await services.ensure(use(), spec(), signal());
    const first = await row();
    expect(first?.handle).not.toHaveProperty("networkFence");
    expect(ensure.mock.calls[0]?.[0].networkFence?.token).toBe(first?.generation);
    await services.ensure(use(), spec(), signal());
    expect(ensure.mock.calls[1]?.[0].networkFence?.token).toBe(first?.generation);
    expect((await row())?.generation).toBeGreaterThan(first?.generation ?? 0);
  });

  const open = () =>
    sql`UPDATE capybara.orgs SET settings = '{"deviceNetwork":null}'::jsonb WHERE id = ${seed.orgId}`.execute(
      raw,
    );

  it.each(["request", "stream"])(
    "checks the network before an existing %s even at machine reach",
    async (path) => {
      await setHosts(["example.com"]);
      await services.ensure(use(), spec(), signal());
      const sent = vi.spyOn(provider, "serviceRequest");
      const stream = vi.fn(async () => "opened");
      const admit = async () => {
        if (path === "request")
          return services.request(use(), spec().name, text("ping"), 5000, signal(), {
            ifRunning: true,
          });
        const h = await hold();
        try {
          return await services.withConfirmedReach(
            seed.orgId,
            deviceId,
            spec().name,
            h.h,
            h.p,
            h.signal,
            stream,
          );
        } finally {
          await h.release();
        }
      };
      await setHosts([]);
      await admit();
      expect((await appliedNetwork()).allowlist).not.toContain("example.com");
      expect(path === "request" ? sent : stream).toHaveBeenCalledTimes(1);

      await open();
      await services.ensure(use(), spec(), signal());
      provider.declarations.egressAllowlist = false;
      await setHosts([]);
      await expect(admit()).rejects.toThrow();
      expect(path === "request" ? sent : stream).toHaveBeenCalledTimes(1);
      expect(await fakeSandboxState(root, await instanceId())).toBe("suspended");
    },
  );

  it("records a loopback refresh widening so the restored ceiling narrows again", async () => {
    await setHosts([]);
    await services.ensure(use(), spec(), signal());
    await setHosts(["example.com"]);
    await services.refreshLoopback(seed.orgId, deviceId, spec().name, signal(), owner());
    expect((await appliedNetwork()).allowlist).toContain("example.com");
    await setHosts([]);
    await svc.ensureRunning(use(), signal());
    expect((await appliedNetwork()).allowlist).not.toContain("example.com");
  });

  it("rejects a held service use if the network changes before dispatch", async () => {
    await setHosts(["example.com"]);
    await services.ensure(use(), spec(), signal());
    const h = await hold();
    const send = vi.fn(async () => "opened");
    try {
      afterAdmission = async () => {
        await setHosts([]);
      };
      await expect(
        services.withConfirmedReach(seed.orgId, deviceId, spec().name, h.h, h.p, h.signal, send),
      ).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
    } finally {
      await h.release();
    }
  });

  it("retries an interrupted pending narrowing before a stopped service can skip quarantine", async () => {
    await setHosts([]);
    await services.ensure(use(), spec(), signal());
    await services.stop(use(), spec().name, signal());
    const before = await row();
    await setHosts(["example.com"]);
    const stat = provider.stat.bind(provider);
    vi.spyOn(provider, "stat").mockImplementationOnce(async (...args) => {
      await stat(...args);
      throw new Error("lost reply");
    });
    await expect(svc.ensureRunning(use(), signal())).rejects.toThrow("lost reply");
    expect((await appliedNetwork()).allowlist).toContain("example.com");
    await setHosts([]);
    // A second holder committed pending A but crashed before sending it. B is still live.
    await sql`UPDATE capybara.device_instances SET instance_limits = jsonb_set(instance_limits, '{pending}', ${JSON.stringify(before?.instance_limits)}::jsonb) WHERE device_id = ${deviceId}`.execute(
      raw,
    );
    vi.spyOn(provider, "stat").mockRejectedValueOnce(new Error("retry failed"));
    await expect(services.refresh(use(), spec().name, signal())).rejects.toThrow("retry failed");
    expect(await fakeSandboxState(root, await instanceId())).toBe("suspended");
  });

  it.each(["use", "refresh"])("reconciles an uncertain open resume on %s", async (path) => {
    provider.declarations.egressAllowlist = false;
    await open();
    await svc.ensureRunning(use(), signal());
    await svc.suspendIdle(new Date(Date.now() + DAY));
    const resume = provider.resume.bind(provider);
    let inFlight: unknown;
    vi.spyOn(provider, "resume").mockImplementationOnce(async (...args) => {
      inFlight = (await row())?.instance_limits;
      await resume(...args);
      throw new Error("resume reply lost");
    });
    await expect(svc.ensureRunning(use(), signal())).rejects.toThrow();
    const instance = await row();
    const id = await instanceId();
    expect(await fakeSandboxState(root, id)).toBe("suspended");
    expect(instance?.instance_limits).toBeNull();
    expect(inFlight).toHaveProperty("pending");
    // Model interruption after a remote resume but before its running commit or stop.
    await sql`UPDATE capybara.device_instances SET instance_limits = ${JSON.stringify(inFlight)}::jsonb WHERE device_id = ${deviceId}`.execute(
      raw,
    );
    expect((await row())?.instance_limits).toHaveProperty("pending");
    await resume(
      { id, networkFence: { token: instance?.generation ?? 0 } },
      { rules: { writeRoots: "instance", privateHosts: [], publicNetwork: "open" } },
      signal(),
    );
    await setHosts([]);
    const action =
      path === "use"
        ? svc.ensureRunning(use(), signal())
        : services.refresh(use(), spec().name, signal());
    await expect(action).rejects.toMatchObject({ code: "device.provider_no_allowlist" });
    expect(await fakeSandboxState(root, id)).toBe("suspended");
    expect((await row())?.status).toBe("suspended");
  });

  it.each(["off", "on"])(
    "keeps unstamped cleanup bare with provider %s and never wakes a paused instance",
    async (state) => {
      await setHosts([]);
      await services.ensure(use(), spec(), signal());
      const id = await instanceId();
      await sql`UPDATE capybara.device_instances SET instance_limits = instance_limits - 'networkGeneration' WHERE device_id = ${deviceId}`.execute(
        raw,
      );
      if (state === "off") onInOrg = [];
      else await provider.suspend({ id }, signal());
      const stat = vi.spyOn(provider, "stat");
      const resume = vi.spyOn(provider, "resume");
      const status = vi.spyOn(provider, "serviceStatus");
      const stop = vi.spyOn(provider, "stopService");
      expect((await services.status(use(), spec().name, signal()))?.state).toBe(
        state === "off" ? "running" : "stopped",
      );
      await services.stop(use(), spec().name, signal());
      expect(status.mock.calls[0]?.[0]).toEqual({ id });
      expect(stop.mock.calls[0]?.[0]).toEqual({ id });
      expect(stat).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      expect(await fakeServiceRunning(root, id, spec().name)).toBe(false);
      if (state === "on") expect(await fakeSandboxState(root, id)).toBe("suspended");
    },
  );

  it("stops preflight on a deleted unstamped row without a caller deadline", async () => {
    await setHosts([]);
    await svc.ensureRunning(use(), signal());
    const found = await svc.currentInstance(deviceId);
    if (!found) throw new Error("missing instance");
    const current = { ...found, authority: WORKER_AUTHORITY };
    await sql`UPDATE capybara.device_instances SET instance_limits = instance_limits - 'networkGeneration' WHERE device_id = ${deviceId}`.execute(
      raw,
    );
    await sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${deviceId}`.execute(raw);
    const apply = svc.applyLimitsIfRunning.bind(svc);
    const preflight = vi
      .spyOn(svc, "applyLimitsIfRunning")
      .mockImplementationOnce(apply)
      .mockRejectedValue(new Error("repeated not_running"));
    const send = vi.fn(async () => {});
    expect(await svc.ifRunning(deviceId, current, send)).toMatchObject({ kind: "not_running" });
    expect(preflight).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(await updates()).toHaveLength(0);
    expect(await svc.ifRunning(deviceId, { ...current, maintenance: true }, send)).toMatchObject({
      kind: "ran",
    });
    expect(send).toHaveBeenCalledOnce();
    expect(preflight).toHaveBeenCalledOnce();
  });

  it("publishes an unstamped ready baseline exclusively before allowing a shared reader", async () => {
    await setHosts([]);
    await svc.ensureRunning(use(), signal());
    const before = await row();
    if (!before) throw new Error("missing instance");
    await sql`UPDATE capybara.device_instances SET instance_limits = instance_limits - 'networkGeneration' WHERE device_id = ${deviceId}`.execute(
      raw,
    );
    const read = vi.fn(async (_p, h) => {
      expect(await updates()).toHaveLength(1);
      expect(h.networkFence.token).toBeGreaterThan(before.generation);
      expect((await row())?.instance_limits).toMatchObject({
        networkGeneration: h.networkFence.token,
      });
    });
    await svc.ifRunning(
      deviceId,
      { createdAt: before.created_at, authority: WORKER_AUTHORITY },
      read,
      signal(),
    );
    expect(read).toHaveBeenCalledOnce();
  });

  it("refuses an ensure whose policy widens after acquisition without publishing that widening", async () => {
    await setHosts([]);
    await svc.ensureRunning(use(), signal());
    const ensure = vi.spyOn(provider, "ensureService");
    const verify = svc.verifiedNetwork.bind(svc);
    vi.spyOn(svc, "verifiedNetwork").mockImplementationOnce(async (...args) => {
      await setHosts(["example.com"]);
      return verify(...args);
    });
    await expect(services.ensure(use(), spec(), signal())).rejects.toThrow(
      "Device network authority changed",
    );
    expect(ensure).not.toHaveBeenCalled();
    expect((await appliedNetwork()).allowlist).not.toContain("example.com");
  });

  it("allows reverse-order publication and reuse by equivalent shared readers", async () => {
    await setHosts([]);
    await svc.ensureRunning(use(), signal());
    const args = {
      path: "/workspace",
      rules: {
        writeRoots: "instance" as const,
        privateHosts: [],
        publicNetwork: { allowlist: (await appliedNetwork()).allowlist },
      },
    };
    const found = await svc.currentInstance(deviceId);
    if (!found) throw new Error("missing instance");
    const current = { ...found, authority: WORKER_AUTHORITY };
    const entered = await svc.ifRunning(deviceId, current, async (_, first) => {
      await service().ifRunning(deviceId, current, async (_, second) => {
        await provider.stat(second, args, signal());
        await provider.stat(first, args, signal());
      });
      await provider.stat(first, args, signal());
    });
    expect(entered.kind).toBe("ran");
  });

  const wildcard = ["*.example.org"];
  const redundant = [...wildcard, "api.example.org"];
  it.each([
    { before: wildcard, after: redundant },
    { before: redundant, after: wildcard },
    {
      before: wildcard,
      after: [...wildcard, ...Array.from({ length: 100 }, (_, i) => `h${i}.example.org`)],
    },
  ])(
    "reuses the installed service publication after an equivalent edit %#",
    async ({ before, after }) => {
      await setHosts(before);
      const started = await services.ensure(use(), spec(), signal());
      const installed = await row();
      const h = await hold();
      const ensure = vi.spyOn(provider, "ensureService");
      try {
        await setHosts(after);
        expect(await svc.limitsState(use())).toMatchObject({
          applied: { network: { hosts: before } },
          effective: { network: { hosts: [...after].sort() } },
          pendingNextUse: false,
          pendingFilesReset: false,
        });
        expect(await services.refresh(use(), spec().name, signal())).toEqual(started);
        expect(h.signal.aborted).toBe(false);
        expect(await svc.verifiedNetwork(seed.orgId, deviceId, h.h)).toEqual({
          kind: "allowlist",
          hosts: before,
        });
        expect(await services.ensure(use(), spec(), signal())).toEqual(started);
        const answer = await services.request(use(), spec().name, text("ping"), 5000, signal());
        expect(new TextDecoder().decode(answer)).toBe("ping");
        expect(ensure).toHaveBeenCalled();
        for (const [handle, , opts] of ensure.mock.calls) {
          expect(handle).toEqual(h.h);
          expect(opts.rules).toEqual({
            writeRoots: "instance",
            privateHosts: [],
            publicNetwork: { allowlist: before },
          });
        }
        expect((await row())?.instance_limits).toEqual(installed?.instance_limits);
        expect(await updates()).toHaveLength(0);
        expect(await fakeServiceStarts(root)).toBe(1);
        expect(h.signal.aborted).toBe(false);
      } finally {
        await h.release();
      }
    },
  );

  it.each([
    { before: wildcard, after: ["api.example.org"] },
    { before: ["api.example.org"], after: wildcard },
  ])("publishes a real wildcard change before service reuse %#", async ({ before, after }) => {
    await setHosts(before);
    const started = await services.ensure(use(), spec(), signal());
    const h = await hold();
    try {
      await setHosts(after);
      const send = vi.fn(async () => true);
      await expect(
        services.withConfirmedReach(seed.orgId, deviceId, spec().name, h.h, h.p, h.signal, send),
      ).rejects.toMatchObject({ code: "not_running" });
      expect(send).not.toHaveBeenCalled();
      expect(await svc.limitsState(use())).toMatchObject({
        applied: { network: { hosts: before } },
        effective: { network: { hosts: after } },
        pendingNextUse: true,
      });
    } finally {
      await h.release();
    }
    expect(await services.refresh(use(), spec().name, signal())).toEqual(started);
    expect(await updates()).toHaveLength(1);
    expect(await appliedNetwork()).toEqual({ allowlist: after });
    expect(await svc.limitsState(use())).toMatchObject({ pendingNextUse: false });
  });

  it("applies a widened allowlist to the running instance; the service keeps running and viewers yield", async () => {
    await setHosts([]);
    const started = await services.ensure(use(), spec(), signal());
    const h = await hold();
    await setHosts(["example.com"]);
    expect(await services.refresh(use(), "fake-ext.echo", signal())).toEqual(started);
    expect(await updates()).toHaveLength(1);
    expect((await appliedNetwork()).allowlist).toContain("example.com");
    expect(await fakeServiceStarts(root)).toBe(1);
    // the exclusive lease ended the stream hold (ruling R7): the panel reconnects
    await aborted(h.signal);
    await h.release();
    // applied: the next refresh and the next use change nothing
    await services.refresh(use(), "fake-ext.echo", signal());
    await services.request(use(), "fake-ext.echo", text("ping"), 5_000, signal());
    expect(await updates()).toHaveLength(1);
  });

  it("limits that already apply take no lease: an open viewer stays", async () => {
    await setHosts(["example.com"]);
    await services.ensure(use(), spec(), signal());
    const h = await hold();
    await services.refresh(use(), "fake-ext.echo", signal());
    expect(await updates()).toHaveLength(0);
    expect(h.signal.aborted).toBe(false);
    await h.release();
  });

  it("a suspended instance is not resumed: the next use applies the limits", async () => {
    await setHosts([]);
    await services.ensure(use(), spec(), signal());
    const id = await instanceId();
    expect(await svc.suspendIdle(new Date(Date.now() + DAY))).toBe(1);
    await setHosts(["example.com"]);
    expect(await services.refresh(use(), "fake-ext.echo", signal())).toBeNull();
    expect(await fakeSandboxState(root, id)).toBe("suspended");
    expect(await updates()).toHaveLength(0);
    expect((await readFakeSandboxOps(root)).some((o) => o[0] === "resume")).toBe(false);
    await services.ensure(use(), spec(), signal());
    expect((await appliedNetwork()).allowlist).toContain("example.com");
  });

  it("a use holding the device on another replica keeps it: refresh waits for it, then applies", async () => {
    await setHosts([]);
    await services.ensure(use(), spec(), signal());
    await setHosts(["example.com"]);
    // another replica's holder (its own SandboxService on the same Postgres and Redis)
    const other = service();
    const current = await other.currentInstance(deviceId);
    if (!current) throw new Error("no instance");
    let letGo = () => {};
    const gate = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let entered = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = other.ifRunning(
      deviceId,
      { createdAt: current.createdAt, authority: WORKER_AUTHORITY },
      async () => {
        entered();
        await gate;
      },
    );
    await inside;
    const refreshed = services.refresh(use(), "fake-ext.echo", signal());
    // the waiter's intent: new shared leases wait behind it
    await vi.waitFor(
      async () => expect(await redis.exists(`capk:sandbox-intent:${deviceId}`)).toBe(1),
      { timeout: 10_000, interval: 20 },
    );
    expect(await updates()).toHaveLength(0);
    letGo();
    expect((await held).kind).toBe("ran");
    expect((await refreshed)?.state).toBe("running");
    expect(await updates()).toHaveLength(1);
    expect(await fakeServiceStarts(root)).toBe(1);
  });

  /** Another replica's use holding the device's shared lease until `letGo()`. */
  const holdElsewhere = async () => {
    const other = service();
    const current = await other.currentInstance(deviceId);
    if (!current) throw new Error("no instance");
    let letGo = () => {};
    const gate = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let entered = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const done = other.ifRunning(
      deviceId,
      { createdAt: current.createdAt, authority: WORKER_AUTHORITY },
      async () => {
        entered();
        await gate;
      },
    );
    await inside;
    return { letGo, done };
  };
  const intentKey = () => `capk:sandbox-intent:${deviceId}`;
  const intentSet = () =>
    vi.waitFor(async () => expect(await redis.exists(intentKey())).toBe(1), {
      timeout: 10_000,
      interval: 20,
    });

  it("a stopped service needs nothing now: the instance is left as it is", async () => {
    await setHosts([]);
    await services.ensure(use(), spec(), signal());
    const id = await instanceId();
    await services.stop(use(), "fake-ext.echo", signal());
    const h = await hold();
    await setHosts(["example.com"]);
    expect((await services.refresh(use(), "fake-ext.echo", signal()))?.state).toBe("stopped");
    expect(await updates()).toHaveLength(0);
    expect(await instanceId()).toBe(id);
    expect(h.signal.aborted).toBe(false);
    await h.release();
    // the next use applies them
    await services.ensure(use(), spec(), signal());
    expect(await updates()).toHaveLength(1);
  });

  it("a use outlasting sandbox.lockWaitSeconds keeps the device: busy, intent cleared, no update", async () => {
    config = { ...config, sandbox: { ...config.sandbox, lockWaitSeconds: 0.3 } };
    await setHosts([]);
    await services.ensure(use(), spec(), signal());
    await setHosts(["example.com"]);
    const held = await holdElsewhere();
    await expect(services.refresh(use(), "fake-ext.echo", signal())).rejects.toMatchObject({
      code: "sandbox.busy",
    });
    expect(await redis.exists(intentKey())).toBe(0);
    expect(await updates()).toHaveLength(0);
    held.letGo();
    expect((await held.done).kind).toBe("ran");
    expect((await row())?.status).toBe("running");
  });

  it("an abort during the wait reaches no provider", async () => {
    await setHosts([]);
    await services.ensure(use(), spec(), signal());
    await setHosts(["example.com"]);
    const held = await holdElsewhere();
    const ac = new AbortController();
    const refreshed = services.refresh(use(), "fake-ext.echo", ac.signal);
    await intentSet();
    ac.abort(new Error("caller gave up"));
    await expect(refreshed).rejects.toThrow(/caller gave up/);
    expect(await redis.exists(intentKey())).toBe(0);
    held.letGo();
    await held.done;
    expect(await updates()).toHaveLength(0);
    expect((await readFakeSandboxLimits(root)).filter((e) => e.op === "update")).toHaveLength(0);
    expect((await row())?.status).toBe("running");
  });

  it("the apply and the ensure after it have their own budget: a spent caller signal skips neither", async () => {
    await setHosts([]);
    await services.ensure(use(), spec(), signal());
    await setHosts(["example.com"]);
    const signals: AbortSignal[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stat = provider.stat.bind(provider);
    provider.stat = async (h, args, sig) => {
      signals.push(sig);
      await gate;
      return stat(h, args, sig);
    };
    const ac = new AbortController();
    const refreshed = services.refresh(use(), "fake-ext.echo", ac.signal);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const ensuresBefore = (await readFakeSandboxOps(root)).filter(
      (o) => o[0] === "service-if-running",
    ).length;
    ac.abort(new Error("caller gave up"));
    expect(signals[0]?.aborted).toBe(false);
    release();
    // the update completes and is recorded, and the ifRunning ensure after it runs on its own
    // budget although the caller's signal is spent (a provider restarts the service there)
    expect((await refreshed)?.state).toBe("running");
    const ensuresAfter = (await readFakeSandboxOps(root)).filter(
      (o) => o[0] === "service-if-running",
    ).length;
    expect(ensuresAfter).toBe(ensuresBefore + 1);
    expect(await updates()).toHaveLength(1);
    expect((await row())?.status).toBe("running");
    const id = await instanceId();
    expect((await appliedNetwork()).allowlist).toContain("example.com");
    expect(await fakeSandboxState(root, id)).toBe("running");
  });

  it("a refused baseline change never records success", async () => {
    await setHosts([]);
    await services.ensure(use(), spec(), signal());
    const before = await row();
    await setHosts(["example.com"]);
    vi.spyOn(provider, "stat").mockRejectedValueOnce(new Error("network refusal"));
    await expect(services.refresh(use(), "fake-ext.echo", signal())).rejects.toThrow(
      "network refusal",
    );
    expect((await row())?.instance_limits).toMatchObject({
      ...(before?.instance_limits as object),
      pending: expect.anything(),
    });
    await services.refresh(use(), "fake-ext.echo", signal());
    expect((await appliedNetwork()).allowlist).toContain("example.com");
  });

  it("a device deleted while the refresh waited gets nothing applied or recreated", async () => {
    provider = createFakeSandbox(root);
    await setHosts([]);
    await services.ensure(use(), spec(), signal());
    const id = await instanceId();
    await setHosts(["example.com"]);
    const held = await holdElsewhere();
    const refreshed = services.refresh(use(), "fake-ext.echo", signal());
    await intentSet();
    await sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${deviceId}`.execute(raw);
    held.letGo();
    await held.done;
    await refreshed;
    expect(await instanceId()).toBe(id);
    expect((await readFakeSandboxLimits(root)).filter((e) => e.op === "create")).toHaveLength(1);
    expect((await readFakeSandboxOps(root)).some((o) => o[0] === "destroy")).toBe(false);
  });
});

describe("stream holds", () => {
  const hold = (sig: AbortSignal = signal()) => svc.holdForStream(deviceId, seed.orgId, sig);
  // idle (past suspendAfterIdleMinutes) but not past maxRunningMinutes
  const idle = () => new Date(Date.now() + 30 * MIN);

  it("idle suspension skips a device held for a stream", async () => {
    await services.ensure(use(), spec(), signal());
    const h = await hold();
    expect(await svc.suspendIdle(idle())).toBe(0);
    expect(h.signal.aborted).toBe(false);
    await h.release();
    expect(await svc.suspendIdle(idle())).toBe(1);
  });

  it("a hold taken while the sweep waits for the device is seen under its lease", async () => {
    await services.ensure(use(), spec(), signal());
    // the sweep reads no hold, then a viewer opens before the sweep takes the device's lease
    const leases = (svc as unknown as { leases: { streamHolds(id: string): Promise<number> } })
      .leases;
    const real = leases.streamHolds.bind(leases);
    let h: Awaited<ReturnType<typeof hold>> | undefined;
    vi.spyOn(leases, "streamHolds").mockImplementationOnce(async (id) => {
      const n = await real(id);
      h = await hold();
      return n;
    });
    expect(await svc.suspendIdle(idle())).toBe(0);
    expect((await row())?.status).toBe("running");
    expect(h?.signal.aborted).toBe(false);
    await h?.release();
    vi.restoreAllMocks();
    expect(await svc.suspendIdle(idle())).toBe(1);
  });

  it("another replica's idle suspension and destruction skip a held device", async () => {
    await services.ensure(use(), spec(), signal());
    const h = await hold();
    // a second service over the same Redis and database: another replica's sweeps
    const other = service();
    expect(await other.suspendIdle(idle())).toBe(0);
    expect(await other.destroyInactive(new Date(Date.now() + 30 * DAY))).toBe(0);
    await h.release();
    expect(await other.suspendIdle(idle())).toBe(1);
  });

  it("the forced suspension after maxRunningMinutes proceeds with a hold open", async () => {
    await services.ensure(use(), spec(), signal());
    const h = await hold();
    expect(await svc.suspendIdle(new Date(Date.now() + DAY))).toBe(1);
    await aborted(h.signal);
    expect((await row())?.status).toBe("suspended");
    await h.release();
  });

  it("a hold yields to a limits change: its signal aborts and the change completes", async () => {
    config.devices.network = { mode: "open" };
    const setHosts = (hosts: string[]) =>
      sql`UPDATE capybara.orgs SET settings = ${JSON.stringify({
        outsideSandbox: "off",
        deviceNetwork: { hosts },
      })}::jsonb WHERE id = ${seed.orgId}`.execute(raw);
    await setHosts([]);
    await services.ensure(use(), spec(), signal());
    const h = await hold();
    await setHosts(["example.com"]);
    // the next use applies the widened allowlist under the exclusive lease
    await services.request(use(), "fake-ext.echo", text("ping"), 5_000, signal());
    const ops = (await readFakeSandboxOps(root)).filter((o) => o[0] === "stat");
    expect(ops).toHaveLength(1);
    await aborted(h.signal);
    await h.release();
  });

  it("a hold yields to destroyDevice: its signal aborts and the device is destroyed", async () => {
    await services.ensure(use(), spec(), signal());
    const h = await hold();
    await svc.destroyDevice(deviceId);
    expect(await row()).toBeUndefined();
    await aborted(h.signal);
    await h.release();
  });

  it("holds take no command slot", async () => {
    config = KernelConfigSchema.parse({
      db: { url: pgc.url },
      redis: { url: rdc.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      sandbox: { maxConcurrentCommands: 1, lockWaitSeconds: 2 },
    });
    await services.ensure(use(), spec(), signal());
    const holds = [await hold(), await hold(), await hold()];
    // the one slot is free for commands while three viewers are open
    const answer = await services.request(use(), "fake-ext.echo", text("ping"), 5_000, signal());
    expect(new TextDecoder().decode(answer)).toBe("ping");
    for (const h of holds) expect(h.signal.aborted).toBe(false);
    for (const h of holds) await h.release();
  });

  it("an aborted signal releases the hold", async () => {
    await services.ensure(use(), spec(), signal());
    const ctl = new AbortController();
    const h = await hold(ctl.signal);
    expect(await svc.suspendIdle(idle())).toBe(0);
    ctl.abort();
    expect(h.signal.aborted).toBe(true);
    // release after the abort is the same release (idempotent) and resolves once it is done
    await h.release();
    expect(await svc.suspendIdle(idle())).toBe(1);
  });

  it("a hold opens a stream to the service", async () => {
    await services.ensure(use(), spec(), signal());
    const h = await hold();
    try {
      const stream = await h.p.openStream(h.h, { service: "fake-ext.echo" }, signal());
      const it = stream.messages[Symbol.asyncIterator]();
      await stream.send(text("one"));
      expect(new TextDecoder().decode((await it.next()).value as Uint8Array)).toBe("one");
      await stream.send(text("two"));
      expect(new TextDecoder().decode((await it.next()).value as Uint8Array)).toBe("two");
      stream.close("done");
      expect((await stream.closed).reason).toBe("done");
    } finally {
      await h.release();
    }
  });

  it("suspend kills the service", async () => {
    await services.ensure(use(), spec(), signal());
    const id = await instanceId();
    expect(await fakeServiceRunning(root, id, "fake-ext.echo")).toBe(true);
    expect(await svc.suspendIdle(idle())).toBe(1);
    expect(await fakeServiceRunning(root, id, "fake-ext.echo")).toBe(false);
    // the next ensure resumes the instance and starts the service again
    const again = await services.ensure(use(), spec(), signal());
    expect(again.state).toBe("running");
    expect(await fakeServiceStarts(root)).toBe(2);
  });

  it("holdForStream refuses a suspended instance", async () => {
    await services.ensure(use(), spec(), signal());
    const id = await instanceId();
    expect(await svc.suspendIdle(idle())).toBe(1);
    const err = await hold().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeviceAccessError);
    expect((err as DeviceAccessError).code).toBe("provider_unavailable");
    // never resumed
    expect(await fakeSandboxState(root, id)).toBe("suspended");
    expect((await row())?.status).toBe("suspended");
  });

  it("holdForStream refuses a device with no instance", async () => {
    const err = await hold().catch((e: unknown) => e);
    expect((err as DeviceAccessError).code).toBe("provider_unavailable");
    expect(await row()).toBeUndefined();
  });

  it("holdForStream refuses a device whose provider is off in the org", async () => {
    await services.ensure(use(), spec(), signal());
    onInOrg = ["device-fake-b"];
    const err = await hold().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeviceAccessError);
    expect((err as DeviceAccessError).code).toBe("provider_unavailable");
  });

  it("holdForStream refuses a provider without openStream", async () => {
    const other = await seedDevice(raw, seed.orgId, seed.accountId, "device-fake-b");
    const err = await svc.holdForStream(other, seed.orgId, signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeviceAccessError);
    expect((err as DeviceAccessError).code).toBe("capability_missing");
  });
});
