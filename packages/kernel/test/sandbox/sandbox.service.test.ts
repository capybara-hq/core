import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SANDBOX_ROOTS,
  type DeviceProvider,
  DeviceRequestNotSentError,
  deviceExecTag,
  deviceExecTagTime,
  isSandboxGoneError,
  isSandboxOperationOutcomeUnknownError,
  type OperationRules,
  SandboxGoneError,
  type SandboxHandle,
  type SandboxLimits,
  SandboxOperationOutcomeUnknownError,
  StaleFenceError,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type KernelConfig, KernelConfigSchema } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { ApiError } from "../../src/errors.js";
import { deviceProviderCodec } from "../../src/extensions/isolated/codecs/device-provider.js";
import {
  ACQUIRE_EXCLUSIVE,
  ACQUIRE_SHARED,
  DOWNGRADE_SHARED_LEASE,
  RENEW_SHARED_LEASE,
} from "../../src/infra/lock/shared-lease.js";
import type { HeldProvider } from "../../src/sandbox/held-operations.js";
import { SandboxLeases } from "../../src/sandbox/leases.js";
import {
  NETWORK_CONSUMED_TEXT,
  NETWORK_NOT_RESTORED_TEXT,
  NetworkNotSentError,
  NetworkRepublishRequiredError,
} from "../../src/sandbox/network-republish.js";
import type { OperationIntent } from "../../src/sandbox/operation-intents.js";
import {
  INTERRUPTED_CREATE_AFTER_MS,
  SandboxLockLostError,
  type SandboxService,
  SWEEP_BATCH,
} from "../../src/sandbox/sandbox.service.js";
import {
  createFakeSandbox,
  fakeFileSystems,
  fakeSandboxMeta,
  fakeSandboxState,
  readFakeSandboxOps,
  removeFakeFileSystem,
  removeFakeSandbox,
  setFakeFileSystemIdsByName,
  setFakeSandboxDelays,
} from "../fixtures/plugins/device-fake/index.js";
import { fakeNetwork } from "../fixtures/plugins/device-fake/v2.js";
import { truncateTables } from "../helpers/db.js";
import { kubernetesFixture } from "../helpers/kubernetes-fixture.js";
import {
  managedUse,
  type SandboxServiceDeps,
  sandboxLeasesFor,
  sandboxServiceFor,
  seedDevice,
  testOperationInvocation,
} from "../helpers/sandbox.js";

/**
 * The kernel sandbox service keyed by device (spec 2026-11-07-environments-design §4.2, §5.1):
 * a lazily created file system plus instance per device, leases, idle suspension, forced
 * suspension, destruction of the instance after inactivity (files kept), rebuild on `gone`, lost
 * files, file reset and device deletion.
 */

let pgc: TestContainer;
let rdc: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let config: KernelConfig;
let root: string;
let provider: DeviceProvider | undefined;
const warned: string[] = [];
const log = { info() {}, warn: (m: string) => void warned.push(m), error() {} };

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const later = (ms: number) => new Date(Date.now() + ms);
const signal = () => AbortSignal.timeout(30_000);

const service = (
  p: () => DeviceProvider | undefined = () => provider,
  plugin = "device-fake",
  extra: Partial<SandboxServiceDeps> = {},
) =>
  sandboxServiceFor({
    db,
    redis,
    providers: () => {
      const impl = p();
      return impl ? [{ plugin, version: "1.0.0", impl }] : [];
    },
    config: () => config,
    log,
    lockPollMs: 20,
    ...extra,
  });

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis({ shared: true })]);
  await migrate(pgc.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  redis = new Redis(rdc.url);
});

afterAll(async () => {
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rdc?.stop()]);
});

let orgId: string;
/** The org creator: owner of the devices and of the holder conversation. */
let accountId: string;
let envId: string;
/** The agent conversation holding the sandbox (the actor of its commands). */
let conversationId: string;

async function newConversation(org = orgId): Promise<string> {
  const id = randomUUID();
  await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id)
    SELECT ${id}, o.id, (SELECT a.id FROM capybara.agents a WHERE a.org_id = o.id LIMIT 1), o.created_by
    FROM capybara.orgs o WHERE o.id = ${org}`.execute(raw);
  return id;
}

const newDevice = (org = orgId) => seedDevice(raw, org);

async function newOrg(): Promise<string> {
  const owner = randomUUID();
  const id = randomUUID();
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES (${owner}, 'U')`.execute(raw);
  await sql`INSERT INTO capybara.orgs (id, slug, name, created_by)
    VALUES (${id}, ${`o-${id.slice(0, 8)}`}, 'O', ${owner})`.execute(raw);
  await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
    VALUES (${randomUUID()}, ${id}, ${owner}, 'org', 1)`.execute(raw);
  return id;
}

beforeEach(async () => {
  warned.length = 0;
  await redis.flushdb();
  await truncateTables(
    raw,
    "capybara.device_instances, capybara.devices, capybara.accounts, capybara.orgs, " +
      "capybara.extension_installs, capybara.extension_packages",
  );
  if (root) await rm(root, { recursive: true, force: true });
  root = await mkdtemp(join(tmpdir(), "cap-sandbox-"));
  provider = createFakeSandbox(root);
  config = KernelConfigSchema.parse({
    db: { url: pgc.url },
    redis: { url: rdc.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
  });
  orgId = await newOrg();
  accountId = (
    await sql<{
      created_by: string;
    }>`SELECT created_by FROM capybara.orgs WHERE id = ${orgId}`.execute(raw)
  ).rows[0]?.created_by as string;
  envId = await newDevice();
  conversationId = await newConversation();
});

/** The use context of the holder conversation in a device. */
const at = (env = envId, org = orgId, holder = conversationId) => ({
  orgId: org,
  deviceId: env,
  holderConversationId: holder,
  actor: { accountId, conversationId: holder },
});

// The network fence belongs to a single dispatch and is never stored on the instance.
const storedHandle = ({ networkFence: _fence, ...handle }: SandboxHandle) => handle;

const row = (id = envId) =>
  db.selectFrom("device_instances").selectAll().where("device_id", "=", id).executeTakeFirst();
/** Commands run one at a time (the behavior before phase C). */
const oneAtATime = () => {
  config = { ...config, sandbox: { ...config.sandbox, maxConcurrentCommands: 1 } };
};

const ops = async (op?: string) =>
  (await readFakeSandboxOps(root)).filter((o) => op === undefined || o[0] === op);

/** Uses the sandbox once: returns the handle and the use info. */
const use = (s: SandboxService, env = envId, org = orgId) =>
  managedUse(s, at(env, org), async (h, _p, info) => ({ h, info }), signal());

const text = (s: string) => new TextEncoder().encode(s);
/** Writes `/workspace/<name>` through the sandbox. */
const writeIn = (s: SandboxService, name: string, body: string, env = envId) =>
  managedUse(
    s,
    at(env),
    (h, p, _i, sig) => p.writeFile(h, `/workspace/${name}`, text(body), sig),
    signal(),
  );
/** Reads `/workspace/<name>` through the sandbox (null when missing) with the use info. */
const readIn = (s: SandboxService, name: string, env = envId) =>
  managedUse(
    s,
    at(env),
    async (h, p, info, sig) => {
      const r = await p.readFile(h, `/workspace/${name}`, { maxBytes: 1000, signal: sig });
      return { info, h, body: r === null ? null : new TextDecoder().decode(r.data) };
    },
    signal(),
  );

describe("没有提供方", () => {
  it("the device is not available; a use fails device.unavailable (503); the sweeps do nothing", async () => {
    const s = service(() => undefined);
    expect(await s.availableFor(envId, orgId)).toBe(false);
    const err = await use(s).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("device.unavailable");
    expect((err as ApiError).status).toBe(503);
    expect(await s.suspendIdle(later(DAY))).toBe(0);
    expect(await s.destroyInactive(later(30 * DAY))).toBe(0);
    expect(await row()).toBeUndefined();
  });
});

describe("organization network settings for ownerless instances", () => {
  const setOrg = (value: unknown, org = orgId) =>
    sql`UPDATE capybara.orgs SET settings = ${JSON.stringify(value)}::jsonb
      WHERE id = ${org}`.execute(raw);
  const networkOf = async (s: SandboxService, id = envId) =>
    fakeNetwork(root, (await use(s, id)).h.id);

  it("dispatches the first shared Kubernetes command after create, refresh and resume without republishing", async () => {
    const { invoke, p, verbs, close } = await kubernetesFixture();
    const plugin = "device-kubernetes";
    const id = await seedDevice(raw, orgId, accountId, plugin);
    const base = createFakeSandbox(root);
    config.devices.network = { mode: "open" };
    let publicNetwork: OperationRules["publicNetwork"] = "open";
    const impl: DeviceProvider = {
      ...base,
      async create(args) {
        p.identity = { ...p.identity, fence: String(args.fence.token) };
        publicNetwork = args.rules.publicNetwork;
        await invoke({ method: "createFileSystem" });
        await invoke({ method: "create", publicNetwork });
        return base.create(args);
      },
      async stat(h, args, signal) {
        publicNetwork = args.rules.publicNetwork;
        await invoke({
          method: "stat",
          path: args.path,
          publicNetwork,
          networkFence: String(h.networkFence?.token),
        });
        return base.stat(h, args, signal);
      },
      async resume(h, args, signal) {
        publicNetwork = args.rules.publicNetwork;
        await invoke({
          method: "resume",
          live: [],
          publicNetwork,
          networkFence: String(h.networkFence?.token),
        });
        return base.resume(h, args, signal);
      },
    };
    const s = service(() => impl, plugin);
    const command = (networkFence: string, method: "exec" | "startBackground") =>
      invoke(
        {
          method,
          networkFence,
          req: {
            command: "echo ok",
            timeoutMs: 5000,
            maxOutputBytes: 1000,
            tag: "00000000-0000-7000-8000-000000000001",
            rules: { writeRoots: "instance", publicNetwork, privateHosts: [] },
            ...(method === "startBackground" && {
              background: {
                outputPath: "/workspace/.out/task.log",
                retainUntilMs: Date.now() + 60000,
                taskId: "bt_abcdef",
              },
            }),
          },
        },
        false,
      );
    const first = async (method: "exec" | "startBackground") =>
      managedUse(
        s,
        at(id),
        async (h) => {
          const token = h.networkFence?.token;
          if (token === undefined) throw new Error("Missing network token");
          await command(String(token), method);
          expect(await row(id)).toMatchObject({
            generation: token + 1,
            instance_limits: { networkGeneration: token },
          });
          return token;
        },
        signal(),
      );
    try {
      const created = await first("exec");
      expect(verbs).not.toContain("file.stat");
      await setOrg({ outsideSandbox: "allowed", deviceNetwork: { hosts: ["example.com"] } });
      const updated = await first("startBackground");
      expect(updated).toBeGreaterThan(created);
      expect(verbs.filter((v) => v === "file.stat")).toHaveLength(1);
      await expect(command(String(created), "exec")).rejects.toBeInstanceOf(StaleFenceError);
      expect(await s.suspendIdle(later(11 * MIN))).toBe(1);
      expect(await first("exec")).toBeGreaterThan(updated);
      expect(verbs.filter((v) => v === "file.stat")).toHaveLength(1);
    } finally {
      await close();
    }
  });
  it("new instances receive the effective host list for each organization setting", async () => {
    config.devices.network = { mode: "allowlist", hosts: ["example.com", "other.example.com"] };
    const s = service();
    await setOrg({
      outsideSandbox: "off",
      deviceNetwork: { hosts: ["example.com", "outside.example"] },
    });
    expect(await networkOf(s, await newDevice())).toMatchObject({
      allowlist: ["example.com"],
    });
    await setOrg({ outsideSandbox: "off", deviceNetwork: null });
    expect(await networkOf(s, await newDevice())).toMatchObject({
      allowlist: ["example.com", "other.example.com"],
    });
  });

  it("a host addition and network kind change reach the same instance on its next use", async () => {
    const s = service();
    config.devices.network = { mode: "open" };
    await setOrg({
      outsideSandbox: "allowed",
      deviceNetwork: { hosts: ["example.com"] },
    });
    const first = await use(s);
    expect(fakeNetwork(root, first.h.id)).toMatchObject({
      allowlist: ["example.com"],
    });
    await setOrg({
      outsideSandbox: "allowed",
      deviceNetwork: {
        hosts: ["example.com", "other.example.com"],
      },
    });
    const added = await use(s);
    expect(added.h.id).toBe(first.h.id);
    expect(fakeNetwork(root, added.h.id)).toEqual({
      allowlist: ["example.com", "other.example.com"],
    });
    expect((await use(s)).h).toEqual(added.h);
    await setOrg({ outsideSandbox: "allowed" });
    const again = await use(s);
    expect(again.h.id).toBe(first.h.id);
    expect(again.info).toMatchObject({ fresh: false, restarted: false });
    expect(fakeNetwork(root, again.h.id)).toBe("open");
    expect(await ops("create")).toHaveLength(1);
  });
});

describe("lazy creation", () => {
  it("denies public access on an unconfigured platform and organization", async () => {
    const first = await use(service());
    expect(fakeNetwork(root, first.h.id)).toEqual({ allowlist: [] });
  });

  it("the first use creates the file system, then the instance on it (name cap-device-<device>, no image by default, limits from config); later uses reuse them", async () => {
    config.devices.network = { mode: "open" };
    const s = service();
    expect(await s.availableFor(envId, orgId)).toBe(true);
    expect(await ops()).toEqual([]);
    const a = await use(s);
    expect(a.info).toEqual({ fresh: true, restarted: false, roots: DEFAULT_SANDBOX_ROOTS });
    const limits = {
      cpu: 1,
      memoryMb: 2048,
      diskMb: 5120,
      maxCommandSeconds: config.sandbox.limits.maxCommandSeconds,
    };
    const meta = await fakeSandboxMeta(root, a.h.id);
    expect(meta).toEqual({
      name: `cap-device-${envId}`,
      image: null,
      fileSystem: expect.any(String),
      limits,
      // the fence token create got (device update fencing design §6.3)
      fence: expect.any(Number),
    });
    expect(await ops("create-fs")).toEqual([
      ["create-fs", meta?.fileSystem, `cap-device-${envId}`],
    ]);
    const r = await row();
    expect(r).toMatchObject({
      org_id: orgId,
      provider: "device-fake",
      status: "running",
      fs_status: "ready",
      fs_handle: { id: meta?.fileSystem },
    });
    expect(r?.handle).toEqual({ id: a.h.id });
    expect(fakeNetwork(root, a.h.id)).toBe("open");

    const b = await use(s);
    expect(b.info).toEqual({ fresh: false, restarted: false, roots: DEFAULT_SANDBOX_ROOTS });
    expect(b.h).toEqual(a.h);
    expect(await ops("create")).toHaveLength(1);
    expect(await ops("create-fs")).toHaveLength(1);
  });

  it("passes sandbox.image to the provider when it is set", async () => {
    config = { ...config, sandbox: { ...config.sandbox, image: "custom:1" } };
    const a = await use(service());
    expect((await fakeSandboxMeta(root, a.h.id))?.image).toBe("custom:1");
  });

  it("devices are separate: each gets its own file system and instance", async () => {
    const s = service();
    const other = await newDevice();
    const a = await use(s);
    const b = await use(s, other);
    expect(b.h).not.toEqual(a.h);
    expect((await fakeFileSystems(root)).length).toBe(2);
  });

  it("with maxConcurrentCommands 1, concurrent calls of one conversation queue: one create, no overlap", async () => {
    oneAtATime();
    await setFakeSandboxDelays(root, { create: 200 });
    const s = service();
    let active = 0;
    let overlap = false;
    const results = await Promise.all(
      [0, 1, 2].map(() =>
        managedUse(
          s,
          at(),
          async (h, _p, info) => {
            active++;
            if (active > 1) overlap = true;
            await new Promise((r) => setTimeout(r, 30));
            active--;
            return { h, info };
          },
          signal(),
        ),
      ),
    );
    expect(overlap).toBe(false);
    expect(await ops("create")).toHaveLength(1);
    expect(new Set(results.map((r) => r.h.id)).size).toBe(1);
    expect(results.filter((r) => r.info.fresh)).toHaveLength(1);
  });

  it("执行完更新 last_used_at（fn 抛错也更新），fn 的错误原样抛出", async () => {
    const s = service();
    await use(s);
    await sql`UPDATE capybara.device_instances SET last_used_at = now() - interval '1 hour'`.execute(
      raw,
    );
    const err = await managedUse(
      s,
      at(),
      async () => {
        throw new Error("boom");
      },
      signal(),
    ).catch((e: unknown) => e);
    expect((err as Error).message).toBe("boom");
    const r = await row();
    expect(Date.now() - (r as { last_used_at: Date }).last_used_at.getTime()).toBeLessThan(MIN);
  });

  it("a failed create is thrown to the caller; the next call creates the instance on the file system already made", async () => {
    let fail = true;
    const base = createFakeSandbox(root);
    const flaky: DeviceProvider = {
      ...base,
      create: async (a) => {
        if (fail) throw new Error("docker down");
        return base.create(a);
      },
    };
    const s = service(() => flaky);
    // Deny public access so the failure is not attributed to an open network.
    await sql`UPDATE capybara.orgs SET settings =
      '{"outsideSandbox":"off","deviceNetwork":{"hosts":[]}}'::jsonb
      WHERE id = ${orgId}`.execute(raw);
    // the provider's own message stays in the log
    await expect(use(s)).rejects.toMatchObject({ code: "sandbox.create_failed" });
    fail = false;
    const a = await use(s);
    expect(a.info).toEqual({ fresh: true, restarted: false, roots: DEFAULT_SANDBOX_ROOTS });
    expect((await row())?.status).toBe("running");
    expect(await ops("create-fs")).toHaveLength(1);
  });

  it("a caller aborted while waiting fails with the abort reason and creates nothing", async () => {
    oneAtATime();
    const s = service();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered!: () => void;
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    const holder = managedUse(
      s,
      at(),
      async () => {
        entered();
        await gate;
      },
      signal(),
    );
    await inside;
    const ac = new AbortController();
    const waiting = managedUse(s, at(), async () => "x", ac.signal);
    ac.abort(new Error("run aborted"));
    await expect(waiting).rejects.toThrow("run aborted");
    release();
    await holder;
    expect(await ops("create")).toHaveLength(1);
  });
});

describe("空闲休眠（审查重点 3）", () => {
  it("空闲超过 suspendAfterIdleMinutes 后被休眠；下次调用透明恢复（不是新沙箱）", async () => {
    const s = service();
    const a = await use(s);
    expect(await s.suspendIdle(later(5 * MIN))).toBe(0);
    expect(await s.suspendIdle(later(11 * MIN))).toBe(1);
    expect((await row())?.status).toBe("suspended");
    expect(await fakeSandboxState(root, a.h.id)).toBe("suspended");

    const b = await use(s);
    expect(b.info).toEqual({ fresh: false, restarted: false, roots: DEFAULT_SANDBOX_ROOTS });
    expect(b.h.id).toBe(a.h.id);
    expect(b.h.networkFence?.token).toBeGreaterThan(a.h.networkFence?.token ?? 0);
    expect(await ops("resume")).toEqual([["resume", a.h.id, "resumed"]]);
    expect((await row())?.status).toBe("running");
    expect(await fakeSandboxState(root, a.h.id)).toBe("running");
  });

  it("休眠后文件保留", async () => {
    const s = service();
    await managedUse(
      s,
      at(),
      (h, p) => p.writeFile(h, "/workspace/a.txt", new TextEncoder().encode("hi"), signal()),
      signal(),
    );
    await s.suspendIdle(later(11 * MIN));
    const text = await managedUse(
      s,
      at(),
      async (h, p) => {
        const r = await p.readFile(h, "/workspace/a.txt", { maxBytes: 100, signal: signal() });
        return new TextDecoder().decode(r?.data);
      },
      signal(),
    );
    expect(text).toBe("hi");
  });

  it("持续运行超过 maxRunningMinutes 的沙箱即使一直在用也被强制休眠", async () => {
    const s = service();
    await use(s);
    // 一直在用（last_used_at 刚更新），但已连续运行 3 小时
    await sql`UPDATE capybara.device_instances SET running_since = now() - interval '3 hours'`.execute(
      raw,
    );
    expect(await s.suspendIdle(new Date())).toBe(1);
    expect((await row())?.status).toBe("suspended");
  });

  it("命令正在执行（锁被持有）时不休眠，跳过", async () => {
    const s = service();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered!: () => void;
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    const running = managedUse(
      s,
      at(),
      async () => {
        entered();
        await gate;
      },
      signal(),
    );
    await inside;
    await sql`UPDATE capybara.device_instances SET running_since = now() - interval '3 hours',
      last_used_at = now() - interval '1 hour'`.execute(raw);
    expect(await s.suspendIdle(new Date())).toBe(0);
    expect(await s.destroyInactive(later(30 * DAY))).toBe(0);
    expect((await row())?.status).toBe("running");
    release();
    await running;
  });
});

describe("the provider reports the instance gone", () => {
  it("an instance gone while suspended is rebuilt on the same files: restarted is true", async () => {
    const s = service();
    await writeIn(s, "a.txt", "hi");
    const a = (await use(s)).h;
    await s.suspendIdle(later(11 * MIN));
    await removeFakeSandbox(root, a.id);

    const b = await readIn(s, "a.txt");
    expect(b.info).toEqual({ fresh: true, restarted: true, roots: DEFAULT_SANDBOX_ROOTS });
    expect(b.h.id).not.toBe(a.id);
    expect(b.body).toBe("hi");
    expect(await ops("resume")).toEqual([["resume", a.id, "gone"]]);
    expect(await ops("create")).toHaveLength(2);
    expect(await ops("create-fs")).toHaveLength(1);
    expect(await row()).toMatchObject({
      status: "running",
      handle: storedHandle(b.h),
      fs_status: "ready",
    });
  });

  it("an instance row of another provider than the device's: device.unavailable, nothing changes", async () => {
    await sql`UPDATE capybara.devices SET provider = 'sandbox-old' WHERE id = ${envId}`.execute(
      raw,
    );
    await use(service(() => provider, "sandbox-old"));
    await sql`UPDATE capybara.devices SET provider = 'device-fake' WHERE id = ${envId}`.execute(
      raw,
    );
    const before = await row();
    const err = await use(service()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("device.unavailable");
    expect(await row()).toMatchObject({
      provider: "sandbox-old",
      status: "running",
      handle: before?.handle,
      fs_handle: before?.fs_handle,
    });
    expect(await ops("create")).toHaveLength(1);
  });
});

describe("destruction after inactivity", () => {
  it("destroys only the instance after destroyAfterInactiveDays; the file system is kept", async () => {
    const s = service();
    const a = await use(s);
    await s.suspendIdle(later(11 * MIN));
    expect(await s.destroyInactive(later(6 * DAY))).toBe(0);
    expect(await s.destroyInactive(later(8 * DAY))).toBe(1);
    const r = await row();
    expect(r).toMatchObject({ status: "destroyed", fs_status: "ready" });
    expect(r?.destroyed_at).not.toBeNull();
    expect(r?.fs_handle).not.toBeNull();
    expect(await fakeSandboxState(root, a.h.id)).toBeNull();
    expect((await ops("destroy")).map((o) => o[1])).toEqual([a.h.id]);
    expect(await ops("destroy-fs")).toEqual([]);
    expect(await fakeFileSystems(root)).toEqual([r?.fs_handle?.id]);
    // nothing left to destroy: a later sweep does nothing
    expect(await s.destroyInactive(later(30 * DAY))).toBe(0);
  });

  it("inactive device keeps files across rebuild", async () => {
    const s = service();
    await writeIn(s, "notes.txt", "kept");
    const first = (await use(s)).h;
    expect(await s.destroyInactive(later(8 * DAY))).toBe(1);
    const next = await readIn(s, "notes.txt");
    expect(next.body).toBe("kept");
    expect(next.info).toEqual({ fresh: true, restarted: true, roots: DEFAULT_SANDBOX_ROOTS });
    expect(next.h.id).not.toBe(first.id);
    expect((await row())?.status).toBe("running");
    expect(await ops("create-fs")).toHaveLength(1);
  });

  it("a device that was deleted, or whose org was deleted, is destroyed with its files whenever it was last used; its row is deleted", async () => {
    const s = service();
    const deletedOrg = await newOrg();
    const e1 = await newDevice(deletedOrg);
    const e2 = await newDevice();
    const a = await use(s, e1, deletedOrg);
    const b = await use(s, e2);
    const keep = await use(s);
    await sql`UPDATE capybara.orgs SET deleted_at = now() WHERE id = ${deletedOrg}`.execute(raw);
    await sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${e2}`.execute(raw);
    const fsOf = async (h: { id: string }) => (await fakeSandboxMeta(root, h.id))?.fileSystem;
    const doomedFs = [await fsOf(a.h), await fsOf(b.h)];
    const keptFs = await fsOf(keep.h);

    expect(await s.destroyInactive(new Date())).toBe(2);
    expect(await row(e1)).toBeUndefined();
    expect(await row(e2)).toBeUndefined();
    expect((await row())?.status).toBe("running");
    expect(new Set((await ops("destroy")).map((o) => o[1]))).toEqual(new Set([a.h.id, b.h.id]));
    expect(new Set((await ops("destroy-fs")).map((o) => o[1]))).toEqual(new Set(doomedFs));
    expect(await fakeFileSystems(root)).toEqual([keptFs]);
    expect(await fakeSandboxState(root, keep.h.id)).toBe("running");
  });

  it("a deleted device whose instance was already destroyed still loses its files", async () => {
    const s = service();
    await use(s);
    expect(await s.destroyInactive(later(8 * DAY))).toBe(1);
    await sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${envId}`.execute(raw);
    expect(await s.destroyInactive(new Date())).toBe(1);
    expect(await row()).toBeUndefined();
    expect(await fakeFileSystems(root)).toEqual([]);
  });

  it("destroyDevice removes instance and file system; without a row it does nothing", async () => {
    const s = service();
    await writeIn(s, "a.txt", "x");
    const a = await use(s);
    await s.destroyDevice(envId);
    expect(await row()).toBeUndefined();
    expect(await fakeSandboxState(root, a.h.id)).toBeNull();
    expect(await fakeFileSystems(root)).toEqual([]);
    expect(await ops("destroy")).toHaveLength(1);
    expect(await ops("destroy-fs")).toHaveLength(1);
    await s.destroyDevice(randomUUID());
    expect(await ops("destroy")).toHaveLength(1);
  });

  it("a use waiting behind destroyDevice does not resurrect the device", async () => {
    const s = service();
    await use(s);
    const g = gates();
    const holder = managedUse(
      s,
      at(),
      async () => {
        g.entered();
        await g.gate;
      },
      signal(),
    );
    await g.inside;
    // the devices service soft-deletes, then the job destroys
    await sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${envId}`.execute(raw);
    const destroying = s.destroyDevice(envId);
    await new Promise((r) => setTimeout(r, 100));
    // a late use waits behind the destroyer's intent
    const late = use(s).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 100));
    g.release();
    await holder;
    await destroying;
    const err = await late;
    expect((err as ApiError).code).toBe("device.not_found");
    expect(await row()).toBeUndefined();
    expect(await fakeFileSystems(root)).toEqual([]);
    expect(await ops("create-fs")).toHaveLength(1);
    expect(await ops("create")).toHaveLength(1);
  });

  it("destroyDevice waits for a running command to finish", async () => {
    const s = service();
    await use(s);
    const g = gates();
    let finished = false;
    const holder = managedUse(
      s,
      at(),
      async () => {
        g.entered();
        await g.gate;
        finished = true;
      },
      signal(),
    );
    await g.inside;
    const destroying = s.destroyDevice(envId);
    await new Promise((r) => setTimeout(r, 150));
    expect(await ops("destroy")).toHaveLength(0);
    g.release();
    await holder;
    await destroying;
    expect(finished).toBe(true);
    expect(await row()).toBeUndefined();
  });

  it("two replicas sweeping at once suspend / destroy each instance once", async () => {
    const s1 = service();
    const s2 = service();
    const ids = [envId, await newDevice(), await newDevice()];
    for (const id of ids) await use(s1, id);
    await setFakeSandboxDelays(root, { suspend: 50, destroy: 50 });
    const [x, y] = await Promise.all([
      s1.suspendIdle(later(11 * MIN)),
      s2.suspendIdle(later(11 * MIN)),
    ]);
    expect(x + y).toBe(3);
    expect(await ops("suspend")).toHaveLength(3);
    const [p, q] = await Promise.all([
      s1.destroyInactive(later(8 * DAY)),
      s2.destroyInactive(later(8 * DAY)),
    ]);
    expect(p + q).toBe(3);
    expect(await ops("destroy")).toHaveLength(3);
  });
});

describe("lost files", () => {
  it("missing file system raises files_lost", async () => {
    const s = service();
    const a = await use(s);
    await removeFakeFileSystem(root, (await fakeSandboxMeta(root, a.h.id))?.fileSystem as string);
    expect(await s.destroyInactive(later(8 * DAY))).toBe(1);
    const err = await use(s).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("device.files_lost");
    expect((err as ApiError).status).toBe(409);
    expect((await row())?.fs_status).toBe("lost");
    // no silent empty workspace: no new file system was made
    expect(await ops("create-fs")).toHaveLength(1);
    // later uses fail the same way without calling the provider
    const before = (await ops()).length;
    const again = await use(s).catch((e: unknown) => e);
    expect((again as ApiError).code).toBe("device.files_lost");
    expect(await ops()).toHaveLength(before);
  });

  it("a device whose cloud key was retired as dead refuses every use and create with device.engine_unauthorized", async () => {
    const s = service();
    const id = await newDevice();
    await db
      .updateTable("devices")
      .set({ engine_unauthorized_at: new Date(Date.now() - 1000) })
      .where("id", "=", id)
      .execute();
    const before = (await ops()).length;
    const err = await use(s, id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: "device.engine_unauthorized", status: 409 });
    expect((err as ApiError).message).toMatch(/Delete the device/);
    // refused before the provider: no create, no instance
    expect(await ops()).toHaveLength(before);
    expect(await row(id)).toBeUndefined();
  });

  async function lostCluster() {
    await truncateTables(raw, "capybara.device_kubernetes_engines");
    const plugin = "device-kubernetes";
    const id = await seedDevice(raw, orgId, accountId, plugin);
    const engine = randomUUID(),
      deployment = randomUUID(),
      allocation = randomUUID();
    await sql`INSERT INTO capybara.device_kubernetes_engines(engine_id,deployment_id,cluster_uid,namespace,enrolled_by,retired_at,retired_reason)
     VALUES(${engine},${deployment},${randomUUID()},'capybara-devices','operator',now(),'cluster_lost')`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.device_provider_allocations(org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin)
     VALUES(${orgId},${allocation},${id},${plugin},${deployment},${engine},repeat('a',64),'workspace',gen_random_uuid(),1,'keyless')`.execute(
      raw,
    );
    await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE allocation_id=${allocation}`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.device_instances(device_id,org_id,provider,status,fs_status) VALUES(${id},${orgId},${plugin},'none','lost')`.execute(
      raw,
    );
    await sql`UPDATE capybara.devices SET engine_unauthorized_at=now(),kubernetes_lost_allocation_id=${allocation} WHERE id=${id}`.execute(
      raw,
    );
    const device = () =>
      db.selectFrom("devices").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    return { id, device, s: service(() => provider, plugin), allocation, engine, deployment };
  }

  async function currentCluster(id: string, deployment: string) {
    const { KubernetesAllocations } = await import("../../src/sandbox/kubernetes-allocations.js");
    const { handlesFor } = await import("../helpers/identity.js");
    const { withOrgScope } = await import("../../src/infra/database/org-scope.js");
    config = { ...config, deployment: { id: deployment } };
    const engineId = randomUUID(),
      namespace = "capybara-devices";
    await sql`INSERT INTO capybara.device_kubernetes_engines(engine_id,deployment_id,cluster_uid,namespace,enrolled_by)
     VALUES(${engineId},${deployment},${randomUUID()},${namespace},'operator')`.execute(raw);
    const h = handlesFor(db);
    const current = vi.fn(async () => ({ engineId, deploymentId: deployment }));
    const allocations = new KubernetesAllocations(
      h.db,
      h.txHost,
      {
        current,
      } as never,
      {
        get: () => ({
          ...config,
          deployment: { id: deployment },
          devices: { kubernetes: { namespace, storageClass: "block" } },
        }),
      } as never,
    );
    const pins = {
      sandboxImage: `example.org/device@sha256:${"a".repeat(64)}`,
      egressImage: `example.org/egress@sha256:${"b".repeat(64)}`,
      agentDigest: "c".repeat(64),
    };
    const prepare = (call: Parameters<typeof allocations.prepare>[1]) =>
      withOrgScope(orgId, () =>
        allocations.prepare(
          {
            orgId,
            deviceId: id,
            provider: "device-kubernetes",
            method: call.method,
            exclusive: true,
            signal: signal(),
            check: async () => {},
          } as Parameters<typeof allocations.prepare>[0],
          call,
          {},
          pins,
          false,
        ),
      );
    return { prepare, current, engineId };
  }

  async function beforeWorkspaceReservation() {
    const { id, s, allocation, engine, deployment, device } = await lostCluster();
    const oldPod = randomUUID(),
      name = `cap-device-${id}`;
    await sql`INSERT INTO capybara.device_provider_allocations(org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin,parent_fs_allocation_id,state,engine_resource_id,created_at)
    VALUES(${orgId},gen_random_uuid(),${id},'device-kubernetes',${deployment},${engine},repeat('b',64),'instance',gen_random_uuid(),1,'keyless',${allocation},'retired',${oldPod},now()-interval '1 hour')`.execute(
      raw,
    );
    await db
      .updateTable("device_instances")
      .set({ had_instance: true, generation: 2 })
      .where("device_id", "=", id)
      .execute();
    await s.resetFileSystem(id, 0);
    const { prepare, engineId } = await currentCluster(id, deployment);
    // The worker committed creating but has not yet reserved a workspace.
    await db
      .updateTable("device_instances")
      .set({ status: "creating", generation: 4 })
      .where("device_id", "=", id)
      .execute();
    const p = provider as DeviceProvider;
    const byName = vi.spyOn(p, "destroyByName").mockImplementation(async (resource, _, fence) => {
      const result = await prepare({ method: "destroyByName", args: { name: resource, fence } });
      if (result) throw new Error("Unexpected instance transport");
    });
    return {
      id,
      s,
      device,
      name,
      oldPod,
      allocation,
      engine,
      engineId,
      deployment,
      prepare,
      p,
      byName,
    };
  }

  async function eraseAfterSweep(s: SandboxService) {
    const { orgDeviceBlocker } = await import("../../src/erasure/device-cleanup.js");
    const { withOrgScope } = await import("../../src/infra/database/org-scope.js");
    const blocker = () => withOrgScope(orgId, () => orgDeviceBlocker(db, orgId));
    await db.deleteFrom("devices").where("id", "=", envId).execute();
    await db.updateTable("orgs").set({ deleted_at: new Date() }).where("id", "=", orgId).execute();
    expect(await blocker()).toBe("device-destruction-unverified");
    expect(await s.destroyInactive(new Date())).toBe(1);
    expect(await blocker()).toBeUndefined();
  }

  async function bindWorkspace(
    id: string,
    name: string,
    prepare: Awaited<ReturnType<typeof currentCluster>>["prepare"],
  ) {
    const fs = await prepare({
      method: "createFileSystem",
      args: { name, limits: { cpu: 1, memoryMb: 512, diskMb: 2048, maxCommandSeconds: 60 } },
    });
    if (!fs) throw new Error("Missing workspace");
    await fs.deps.bind(fs.binding.generation, name, signal());
    await db
      .updateTable("device_instances")
      .set({ fs_status: "ready", fs_handle: JSON.stringify({ id: name }) })
      .where("device_id", "=", id)
      .execute();
    const p = provider as DeviceProvider;
    const drop = vi.spyOn(p, "destroyFileSystem").mockImplementation(async (fileSystem) => {
      const result = await prepare({ method: "destroyFileSystem", args: { fileSystem } });
      if (!result) throw new Error("Missing workspace cleanup");
      await result.finish();
    });
    return { drop, allocationId: fs.binding.generation };
  }

  it.each(["delete", "org erasure", "pending stop"])(
    "handles %s offline after an ordinary Kubernetes reset with retired history",
    async (action) => {
      await truncateTables(raw, "capybara.device_kubernetes_engines");
      const plugin = "device-kubernetes";
      const id = await seedDevice(raw, orgId, accountId, plugin);
      const name = `cap-device-${id}`;
      const { prepare, current, engineId } = await currentCluster(id, randomUUID());
      await db
        .insertInto("device_instances")
        .values({
          org_id: orgId,
          device_id: id,
          provider: plugin,
          status: "creating",
          generation: 1,
        })
        .execute();
      const { drop, allocationId } = await bindWorkspace(id, name, prepare);
      await db
        .updateTable("device_instances")
        .set({ status: "none" })
        .where("device_id", "=", id)
        .execute();
      const destroyed = async () =>
        (
          await db
            .selectFrom("devices")
            .select("files_destroyed_at")
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).files_destroyed_at;
      const p = provider as DeviceProvider;
      const s = service(() => p, plugin);
      await s.resetFileSystem(id, 0);
      expect(drop).toHaveBeenCalledOnce();
      expect(await row(id)).toMatchObject({ status: "none", fs_status: "none", fs_resets: 1 });
      expect(
        await db
          .selectFrom("device_provider_allocations")
          .select(["state", "engine_id"])
          .where("device_id", "=", id)
          .execute(),
      ).toEqual([{ state: "retired", engine_id: engineId }]);

      current.mockClear().mockRejectedValue(new Error("Cluster offline"));
      const byName = vi.spyOn(p, "destroyFileSystemByName").mockImplementation(async (resource) => {
        await prepare({ method: "destroyFileSystemByName", args: { name: resource } });
      });
      if (action === "org erasure") {
        await eraseAfterSweep(s);
      } else {
        await db
          .updateTable("devices")
          .set({ deleted_at: new Date() })
          .where("id", "=", id)
          .execute();
        if (action === "pending stop") {
          await sql`INSERT INTO capybara.device_provider_stop_evidence(org_id,device_id,source_kind,source_id,target_kind,target_id,allocation_id)
          VALUES(${orgId},${id},'retirement','stop','instance',${randomUUID()},${allocationId})`.execute(
            raw,
          );
          await expect(s.destroyDevice(id)).rejects.toThrow();
          expect(await row(id)).toBeDefined();
          expect(await destroyed()).toBeNull();
          return;
        }
        await s.destroyDevice(id);
      }
      expect(await row(id)).toBeUndefined();
      expect(await destroyed()).not.toBeNull();
      expect(byName).not.toHaveBeenCalled();
      expect(current).not.toHaveBeenCalled();
    },
  );

  it.each(["reset", "delete", "org erasure"])(
    "finishes %s locally after a reset crashes before Kubernetes workspace reservation",
    async (action) => {
      const { id, s, byName, device } = await beforeWorkspaceReservation();
      const files = vi.spyOn(provider as DeviceProvider, "destroyFileSystemByName");
      if (action === "reset") {
        await s.resetFileSystem(id, 1);
        await s.resetFileSystem(id, 1);
        expect(await row(id)).toMatchObject({
          status: "none",
          fs_status: "none",
          fs_resets: 2,
          generation: 5,
        });
        expect((await device()).files_destroyed_at).toBeNull();
      } else {
        if (action === "delete") {
          await db
            .updateTable("devices")
            .set({ deleted_at: new Date() })
            .where("id", "=", id)
            .execute();
          await s.destroyDevice(id);
        } else {
          await eraseAfterSweep(s);
        }
        expect(await row(id)).toBeUndefined();
        expect((await device()).files_destroyed_at).not.toBeNull();
      }
      expect(byName).not.toHaveBeenCalled();
      expect(files).not.toHaveBeenCalled();
    },
  );

  it.each([
    "reserved",
    "retired",
    "live elsewhere",
    "stop",
    "marker",
    "no reset",
    "handle",
    "previous",
    "wrong deployment",
  ])("never infers an empty Kubernetes workspace from incomplete evidence (%s)", async (kind) => {
    const { id, s, device, engine, engineId, deployment, allocation, oldPod } =
      await beforeWorkspaceReservation();
    const p = provider as DeviceProvider;
    const refuse = async () => {
      throw new Error("Transport unavailable");
    };
    const files = vi.spyOn(p, "destroyFileSystemByName").mockImplementation(refuse);
    const instance = vi.spyOn(p, "destroy").mockImplementation(refuse);
    if (kind === "marker")
      await db
        .updateTable("devices")
        .set({ engine_unauthorized_at: new Date(), kubernetes_lost_allocation_id: allocation })
        .where("id", "=", id)
        .execute();
    else if (kind === "no reset")
      await db
        .updateTable("device_instances")
        .set({ fs_resets: 0 })
        .where("device_id", "=", id)
        .execute();
    else if (kind === "handle" || kind === "previous") {
      const handle = JSON.stringify({ id: oldPod });
      await db
        .updateTable("device_instances")
        .set(
          kind === "handle"
            ? { handle }
            : { prev_handle: handle, prev_provider: "device-kubernetes" },
        )
        .where("device_id", "=", id)
        .execute();
    } else if (kind === "wrong deployment")
      await sql`UPDATE capybara.device_kubernetes_engines SET deployment_id=gen_random_uuid() WHERE engine_id=${engine}`.execute(
        raw,
      );
    else if (kind === "stop")
      await sql`INSERT INTO capybara.device_provider_stop_evidence(org_id,device_id,source_kind,source_id,target_kind,target_id,allocation_id)
          VALUES(${orgId},${id},'retirement','stop','instance',${oldPod},${allocation})`.execute(
        raw,
      );
    else
      await sql`INSERT INTO capybara.device_provider_allocations(org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin,state)
          VALUES(${orgId},gen_random_uuid(),${id},'device-kubernetes',${deployment},${kind === "live elsewhere" ? engine : engineId},repeat('b',64),'workspace',gen_random_uuid(),4,'keyless',${kind === "retired" ? "retired" : "reserved"})`.execute(
        raw,
      );
    await expect(s.resetFileSystem(id)).rejects.toThrow();
    expect(await row(id)).toMatchObject({
      status: "creating",
      fs_resets: kind === "no reset" ? 0 : 1,
    });
    await db.updateTable("devices").set({ deleted_at: new Date() }).where("id", "=", id).execute();
    if (kind === "marker") await s.destroyDevice(id);
    else await expect(s.destroyDevice(id)).rejects.toThrow();
    expect(await row(id)).toBeDefined();
    expect((await device()).files_destroyed_at).toBeNull();
    if (kind === "reserved" || kind === "retired") expect(files).toHaveBeenCalled();
    if (kind === "handle") expect(instance).toHaveBeenCalled();
  });

  async function interruptedAfterReset() {
    const { id, s, name, oldPod, allocation, prepare, p, byName } =
      await beforeWorkspaceReservation();
    const { drop, allocationId } = await bindWorkspace(id, name, prepare);
    const create = vi
      .spyOn(p, "create")
      .mockImplementation(async ({ name, limits, fileSystem, rules, fence }) => {
        const result = await prepare({
          method: "create",
          args: { name, limits, fileSystem, rules, fence },
        });
        if (!result || result.deps.profile.fileSystem.allocationId !== allocationId)
          throw new Error("Wrong parent");
        const pod = randomUUID();
        await result.deps.bind(result.binding.generation, pod, signal());
        await result.deps.verifiedIncarnation("current");
        return { id: pod };
      });
    return { s, id, name, oldPod, byName, create, drop, allocation };
  }

  it.each(["use", "reset", "delete"])(
    "recovers a post-reset Kubernetes crash before instance reservation on %s",
    async (action) => {
      const { s, id, name, byName, create, drop } = await interruptedAfterReset();
      if (action === "use") {
        await use(s, id);
        expect(await row(id)).toMatchObject({ status: "running", fs_handle: { id: name } });
        expect(create).toHaveBeenCalledOnce();
        expect(drop).not.toHaveBeenCalled();
      } else {
        if (action === "reset") {
          await s.resetFileSystem(id, 1);
          expect(await row(id)).toMatchObject({ status: "none", fs_status: "none", fs_resets: 2 });
        } else {
          await db
            .updateTable("devices")
            .set({ deleted_at: new Date() })
            .where("id", "=", id)
            .execute();
          await s.destroyDevice(id);
          expect(await row(id)).toBeUndefined();
        }
        expect(drop).toHaveBeenCalledOnce();
        expect(create).not.toHaveBeenCalled();
      }
      expect(byName).toHaveBeenCalledExactlyOnceWith(
        name,
        expect.anything(),
        expect.objectContaining({ token: expect.any(Number) }),
      );
    },
  );

  it.each(["handle", "unconsumed", "no reset"])(
    "refuses a post-reset Kubernetes crash with contradictory evidence (%s)",
    async (kind) => {
      const { s, id, allocation, oldPod, byName, create, drop } = await interruptedAfterReset();
      if (kind === "unconsumed")
        await db
          .updateTable("devices")
          .set({ engine_unauthorized_at: new Date(), kubernetes_lost_allocation_id: allocation })
          .where("id", "=", id)
          .execute();
      else
        await db
          .updateTable("device_instances")
          .set(kind === "handle" ? { handle: JSON.stringify({ id: oldPod }) } : { fs_resets: 0 })
          .where("device_id", "=", id)
          .execute();
      await expect(use(s, id)).rejects.toThrow();
      if (kind === "handle") {
        expect((await row(id))?.handle?.id).toBe(oldPod);
        expect(byName).not.toHaveBeenCalled();
      }
      expect(create).not.toHaveBeenCalled();
      expect(drop).not.toHaveBeenCalled();
    },
  );

  it("consumes the exact lost allocation once and retires an empty reset locally", async () => {
    const { id, s, device, allocation } = await lostCluster();
    await db
      .updateTable("devices")
      .set({ kubernetes_lost_allocation_id: randomUUID() })
      .where("id", "=", id)
      .execute();
    await expect(use(s, id)).rejects.toMatchObject({ code: "device.engine_unauthorized" });
    await expect(s.resetFileSystem(id, 0)).rejects.toMatchObject({
      code: "device.engine_unauthorized",
    });
    expect((await row(id))?.fs_status).toBe("lost");
    await db
      .updateTable("devices")
      .set({ kubernetes_lost_allocation_id: allocation })
      .where("id", "=", id)
      .execute();
    await expect(use(s, id)).rejects.toMatchObject({ code: "device.files_lost" });
    await s.resetFileSystem(id, 0);
    await s.resetFileSystem(id, 0);
    expect(await device()).toMatchObject({
      engine_unauthorized_at: null,
      kubernetes_lost_allocation_id: null,
    });
    expect(await row(id)).toMatchObject({ fs_status: "none", status: "none", fs_resets: 1 });
    await db.updateTable("devices").set({ deleted_at: new Date() }).where("id", "=", id).execute();
    await s.destroyDevice(id);
    expect(await row(id)).toBeUndefined();
    expect((await device()).files_destroyed_at).not.toBeNull();
    expect(await ops()).toEqual([]);
  });

  it.each(["device", "org"])(
    "preserves the loss proof for erasure after %s deletion",
    async (kind) => {
      const { id, s, device, allocation } = await lostCluster();
      if (kind === "device")
        await db
          .updateTable("devices")
          .set({ deleted_at: new Date() })
          .where("id", "=", id)
          .execute();
      else
        await db
          .updateTable("orgs")
          .set({ deleted_at: new Date() })
          .where("id", "=", orgId)
          .execute();
      await expect(s.resetFileSystem(id, 0)).rejects.toThrow();
      await s.destroyDevice(id);
      await s.destroyInactive(later(8 * DAY));
      expect(await device()).toMatchObject({
        kubernetes_lost_allocation_id: allocation,
        files_destroyed_at: null,
      });
      expect(await row(id)).toMatchObject({ fs_status: "lost", status: "none", fs_resets: 0 });
      expect(await ops()).toEqual([]);
    },
  );

  it("resetFileSystem starts an empty workspace", async () => {
    const s = service();
    await writeIn(s, "a.txt", "old");
    const a = await use(s);
    const oldFs = (await fakeSandboxMeta(root, a.h.id))?.fileSystem;
    await s.resetFileSystem(envId);
    expect(await row()).toMatchObject({
      fs_status: "none",
      fs_handle: null,
      handle: null,
      status: "none",
    });
    expect(await fakeSandboxState(root, a.h.id)).toBeNull();
    expect(await fakeFileSystems(root)).toEqual([]);
    expect((await ops("destroy-fs")).map((o) => o[1])).toEqual([oldFs]);
    const next = await readIn(s, "a.txt");
    expect(next.body).toBeNull();
    // a fresh start on new files, not a restart on kept ones
    expect(next.info).toEqual({
      fresh: true,
      restarted: false,
      filesReset: true,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
    expect(await ops("create-fs")).toHaveLength(2);
    expect((await row())?.fs_status).toBe("ready");
  });

  it("after a reset every holder is told once, also when the provider reuses the file system id", async () => {
    // sandbox-docker names a file system's volumes after the device: the id comes back
    await setFakeFileSystemIdsByName(root, true);
    const s = service();
    const other = await newConversation();
    const useAs = (holder: string) =>
      managedUse(s, at(envId, orgId, holder), async (h, _p, info) => ({ h, info }), signal());
    const a = await useAs(conversationId);
    expect((await useAs(other)).info).toEqual({
      fresh: false,
      restarted: false,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
    const fsBefore = (await fakeSandboxMeta(root, a.h.id))?.fileSystem;
    await s.resetFileSystem(envId);
    const next = await useAs(conversationId);
    expect((await fakeSandboxMeta(root, next.h.id))?.fileSystem).toBe(fsBefore);
    // empty files, not an instance restarted on kept ones
    expect(next.info).toEqual({
      fresh: true,
      restarted: false,
      filesReset: true,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
    expect((await useAs(other)).info).toEqual({
      fresh: false,
      restarted: false,
      filesReset: true,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
    expect((await useAs(conversationId)).info).toEqual({
      fresh: false,
      restarted: false,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
    expect((await useAs(other)).info).toEqual({
      fresh: false,
      restarted: false,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
    // a holder that never used the device just starts
    expect((await useAs(await newConversation())).info).toEqual({
      fresh: false,
      restarted: false,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
  });

  it("an instance destroyed after inactivity on kept files is still a restart, not a reset", async () => {
    await setFakeFileSystemIdsByName(root, true);
    const s = service();
    await use(s);
    await s.suspendIdle(later(11 * MIN));
    expect(await s.destroyInactive(later(8 * DAY))).toBe(1);
    expect((await use(s)).info).toEqual({
      fresh: true,
      restarted: true,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
  });

  it("resetFileSystem after files_lost makes the device usable again", async () => {
    const s = service();
    const a = await use(s);
    await removeFakeFileSystem(root, (await fakeSandboxMeta(root, a.h.id))?.fileSystem as string);
    await s.destroyInactive(later(8 * DAY));
    await expect(use(s)).rejects.toMatchObject({ code: "device.files_lost" });
    await s.resetFileSystem(envId);
    const next = await use(s);
    expect(next.info).toEqual({
      fresh: true,
      restarted: false,
      filesReset: true,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
    expect(await row()).toMatchObject({ status: "running", fs_status: "ready" });
  });
});

describe("actor", () => {
  it("exec carries the actor", async () => {
    const exec = vi.spyOn(provider as DeviceProvider, "exec");
    const s = service();
    await managedUse(
      s,
      at(),
      (h, p, _i, sig) =>
        p.exec(h, { command: "true", timeoutMs: 5000, maxOutputBytes: 100, signal: sig }),
      signal(),
    );
    expect(exec).toHaveBeenCalledOnce();
    const request = exec.mock.calls[0]?.[1];
    expect(deviceExecTagTime(request?.tag ?? "")).not.toBeNull();
    expect(request?.actor).toMatchObject({ accountId, conversationId });
  });
});

describe("锁", () => {
  it("the lock key is capk:sandbox:<device>, held while running and released after", async () => {
    const s = service();
    let seen: string | null = null;
    await managedUse(
      s,
      at(),
      async (_h: SandboxHandle) => {
        seen = await redis.get(`capk:sandbox:${envId}`);
      },
      signal(),
    );
    expect(seen).not.toBeNull();
    expect(await redis.get(`capk:sandbox:${envId}`)).toBeNull();
  });
});

/** 一个只在测试放行后才 resolve 的 promise 与「已进入」通知。 */
function gates() {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let entered!: () => void;
  const inside = new Promise<void>((r) => {
    entered = r;
  });
  return { gate, release, inside, entered };
}

const lockKey = () => `capk:sandbox:${envId}`;
const waitAborted = (sig: AbortSignal) =>
  new Promise<void>((r) => {
    if (sig.aborted) r();
    else sig.addEventListener("abort", () => r(), { once: true });
  });

describe("锁的防护（fix round 1）", () => {
  it("锁丢失：传给 fn 的 signal 被中止", async () => {
    const s = service(undefined, undefined, { lockTtlMs: 300 });
    const reason = await managedUse(
      s,
      at(),
      async (_h, _p, _info, sig) => {
        expect(sig.aborted).toBe(false);
        // 模拟锁过期后被别人拿走：下一次续租发现锁已不属于自己
        await redis.set(lockKey(), "someone-else");
        await waitAborted(sig);
        return (sig.reason as Error).message;
      },
      signal(),
    );
    expect(reason).toMatch(/lock/);
    // 只删自己持有的锁：别人的锁还在
    expect(await redis.get(lockKey())).toBe("someone-else");
  });

  it("generation 已经变了的过期写入不覆盖记录", async () => {
    const s = service();
    await use(s);
    await s.suspendIdle(later(11 * MIN));
    await setFakeSandboxDelays(root, { resume: 300 });
    const pending = use(s);
    await new Promise((r) => setTimeout(r, 100));
    // 恢复进行中，另一个持有者（锁丢失后）已经改了记录
    await sql`UPDATE capybara.device_instances SET status = 'destroyed', generation = generation + 1`.execute(
      raw,
    );
    await expect(pending).rejects.toThrow(/changed|lost/);
    expect((await row())?.status).toBe("destroyed");
  });

  it("after an old holder lost its lease, a sweep does not suspend while the new holder's fn runs", async () => {
    const s = service(undefined, undefined, { lockTtlMs: 300 });
    await use(s);
    const a = managedUse(
      s,
      at(),
      async (_h, _p, _info, sig) => {
        // the lease expires: its lock and users keys are gone
        await redis.del(lockKey(), `capk:sandbox-users:${envId}`);
        await waitAborted(sig);
      },
      signal(),
    );
    await a;
    const b = gates();
    const holderB = managedUse(
      s,
      at(),
      async () => {
        b.entered();
        await b.gate;
      },
      signal(),
    );
    await b.inside;
    await sql`UPDATE capybara.device_instances SET running_since = now() - interval '3 hours',
      last_used_at = now() - interval '1 hour'`.execute(raw);
    expect(await s.suspendIdle(new Date())).toBe(0);
    expect((await row())?.status).toBe("running");
    b.release();
    await holderB;
  });

  it("waiting longer than lockWaitSeconds: sandbox.busy (409)", async () => {
    config = {
      ...config,
      sandbox: { ...config.sandbox, lockWaitSeconds: 0.2, maxConcurrentCommands: 1 },
    };
    const s = service();
    const g = gates();
    const holder = managedUse(
      s,
      at(),
      async () => {
        g.entered();
        await g.gate;
      },
      signal(),
    );
    await g.inside;
    const err = await use(s).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("sandbox.busy");
    expect((err as ApiError).status).toBe(409);
    g.release();
    await holder;
  });

  it("a device of another org: device.not_found", async () => {
    const s = service();
    await use(s);
    const err = await use(s, envId, await newOrg()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("device.not_found");
  });

  it("a mismatched org cannot create an instance row", async () => {
    const s = service();
    const other = await newOrg();
    const err = await use(s, envId, other).catch((e: unknown) => e);
    expect((err as ApiError).code).toBe("device.not_found");
    expect((err as ApiError).status).toBe(404);
    expect(await row()).toBeUndefined();
    expect(await ops()).toEqual([]);
    // the owner's org still gets its device
    expect((await use(s)).info.fresh).toBe(true);
    expect((await row())?.org_id).toBe(orgId);
  });

  it("a deleted device is not created", async () => {
    await sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${envId}`.execute(raw);
    const err = await use(service()).catch((e: unknown) => e);
    expect((err as ApiError).code).toBe("device.not_found");
    expect(await row()).toBeUndefined();
    expect(await ops()).toEqual([]);
  });
});

describe("restarted is sticky (fix round 1)", () => {
  it("after the instance was destroyed and its rebuild failed, the next use still reports restarted", async () => {
    let fail = false;
    const base = createFakeSandbox(root);
    const flaky: DeviceProvider = {
      ...base,
      create: async (a) => {
        if (fail) throw new Error("docker down");
        return base.create(a);
      },
    };
    const s = service(() => flaky);
    // Deny public access so the failure is not attributed to an open network.
    await sql`UPDATE capybara.orgs SET settings =
      '{"outsideSandbox":"off","deviceNetwork":{"hosts":[]}}'::jsonb
      WHERE id = ${orgId}`.execute(raw);
    await use(s);
    expect(await s.destroyInactive(later(8 * DAY))).toBe(1);
    fail = true;
    // the provider's own message stays in the log
    await expect(use(s)).rejects.toMatchObject({ code: "sandbox.create_failed" });
    fail = false;
    expect((await use(s)).info).toEqual({
      fresh: true,
      restarted: true,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
  });
});

describe("执行中发现实例已不在（SandboxGoneError，fix round 1）", () => {
  it("a managed operation on a vanished instance: its outcome stays unknown, fn is not retried, the instance is rebuilt", async () => {
    const s = service();
    const a = await use(s);
    await removeFakeSandbox(root, a.h.id);
    let calls = 0;
    const err = await managedUse(
      s,
      at(),
      async (h, p, _info, sig) => {
        calls++;
        return p.exec(h, {
          command: "echo ok",
          timeoutMs: 5000,
          maxOutputBytes: 1000,
          signal: sig,
        });
      },
      signal(),
    ).catch((e: unknown) => e);
    // the operation was dispatched: never retried under a new identity (final review m4)
    expect(isSandboxOperationOutcomeUnknownError(err)).toBe(true);
    expect(calls).toBe(1);
    const rebuilt = await row();
    if (!rebuilt?.handle) throw new Error("expected the rebuilt instance");
    expect(rebuilt).toMatchObject({ status: "running" });
    expect((rebuilt.handle as SandboxHandle).id).not.toBe(a.h.id);
    // the holder's next use runs on the rebuilt instance and is told of the restart
    const next = await use(s);
    expect(next.h.id).toBe((rebuilt.handle as SandboxHandle).id);
    expect(next.info).toEqual({ fresh: false, restarted: true, roots: DEFAULT_SANDBOX_ROOTS });
  });

  it("gone outside a dispatched operation (staging): rebuilt in place and fn retried once, restarted is true", async () => {
    const s = service();
    const a = await use(s);
    const infos: unknown[] = [];
    const out = await managedUse(
      s,
      at(),
      async (h, p, info, sig) => {
        infos.push(info);
        if (infos.length === 1) {
          await removeFakeSandbox(root, h.id);
          throw new SandboxGoneError(`fake sandbox ${h.id} is gone`);
        }
        const r = await p.exec(h, {
          command: "echo ok",
          timeoutMs: 5000,
          maxOutputBytes: 1000,
          signal: sig,
        });
        return { h, stdout: r.stdout };
      },
      signal(),
    );
    expect(infos).toEqual([
      { fresh: false, restarted: false, roots: DEFAULT_SANDBOX_ROOTS },
      { fresh: true, restarted: true, roots: DEFAULT_SANDBOX_ROOTS },
    ]);
    expect(out.stdout).toBe("ok\n");
    expect(out.h.id).not.toBe(a.h.id);
    expect(await row()).toMatchObject({ status: "running", handle: storedHandle(out.h) });
  });

  it("a failed destroy leaves the gone handle for a fenced retry before any replacement is created", async () => {
    const base = createFakeSandbox(root);
    const confirmed: string[] = [];
    let fail = true;
    const s = service(
      () => ({
        ...base,
        destroy: async (...args) => {
          if (fail) throw new Error("destroy unavailable");
          await base.destroy(...args);
        },
      }),
      undefined,
      {
        operationIntents: {
          recordDestruction: async (_org, _device, instance) => {
            confirmed.push(instance.generation);
          },
        },
      },
    );
    const old = await use(s);
    const generation = (await row())?.created_at;
    const useGone = () =>
      managedUse(
        s,
        at(),
        async (h) => {
          if (h.id === old.h.id) throw new SandboxGoneError("Instance is gone");
          return h.id;
        },
        signal(),
      );
    await expect(useGone()).rejects.toThrow("destroy unavailable");
    expect(await row()).toMatchObject({ handle: storedHandle(old.h), created_at: generation });
    expect(confirmed).toEqual([]);
    expect(await ops("create")).toHaveLength(1);
    fail = false;
    expect(await useGone()).not.toBe(old.h.id);
    expect(confirmed).toEqual([String(generation?.getTime())]);
    expect(await ops("create")).toHaveLength(2);
  });

  it("重试后仍然 gone：错误抛给调用方", async () => {
    const s = service();
    await use(s);
    let calls = 0;
    const err = await managedUse(
      s,
      at(),
      async (h) => {
        calls++;
        await removeFakeSandbox(root, h.id);
        throw new SandboxGoneError(`fake sandbox ${h.id} is gone`);
      },
      signal(),
    ).catch((e: unknown) => e);
    expect(calls).toBe(2);
    expect(isSandboxGoneError(err)).toBe(true);
  });
});

describe("gone after a durable dispatch (final review m4)", () => {
  it("the outcome stays unknown and fn is not retried; the instance is rebuilt and each lease is left once", async () => {
    const leases = sandboxLeasesFor({ redis, log, pollMs: 20 });
    const left: string[] = [];
    const unregister = leases.unregisterHolder.bind(leases);
    leases.unregisterHolder = async (env, token) => {
      left.push(token);
      return unregister(env, token);
    };
    const s = service(undefined, undefined, { leases });
    const a = await use(s);
    left.length = 0;
    let calls = 0;
    const err = await managedUse(
      s,
      at(),
      async (h) => {
        calls++;
        // the dispatched operation's instance vanished: its outcome is unknown
        await removeFakeSandbox(root, h.id);
        throw new SandboxOperationOutcomeUnknownError("lost after dispatch", {
          cause: new SandboxGoneError("the instance is gone"),
        });
      },
      signal(),
    ).catch((e: unknown) => e);
    expect(isSandboxOperationOutcomeUnknownError(err)).toBe(true);
    // never retried under a new identity
    expect(calls).toBe(1);
    // rebuilt on the kept files at once
    const rebuilt = await row();
    if (!rebuilt?.handle) throw new Error("expected the rebuilt instance");
    expect(rebuilt.status).toBe("running");
    expect((rebuilt.handle as SandboxHandle).id).not.toBe(a.h.id);
    expect(await fakeSandboxState(root, (rebuilt.handle as SandboxHandle).id)).toBe("running");
    // the use's lease and the rebuild's were each left exactly once; nothing is held after
    expect(left).toHaveLength(2);
    expect(new Set(left).size).toBe(2);
    expect(await redis.hlen(`capk:sandbox-holders:${envId}`)).toBe(0);
    const free = await leases.tryExclusive(envId);
    expect(free).not.toBeNull();
    await free?.release();
    // the holder's next call runs on the rebuilt instance and is told of the restart
    const next = await use(s);
    expect(next.h.id).toBe((rebuilt.handle as SandboxHandle).id);
    expect(next.info).toMatchObject({ restarted: true });
  });
});

describe("gone before the request was sent (#643)", () => {
  it.each([
    ["not sent", (gone: Error) => new DeviceRequestNotSentError("not sent", { cause: gone })],
    [
      "a reconciled operation left unknown",
      (gone: Error) =>
        new SandboxOperationOutcomeUnknownError("still unknown", {
          cause: new DeviceRequestNotSentError("not sent", { cause: gone }),
        }),
    ],
  ])("%s: the error is kept, fn is not retried, the instance is rebuilt", async (_, errorOf) => {
    const s = service();
    const a = await use(s);
    let calls = 0;
    const thrown = errorOf(new SandboxGoneError("the instance is gone"));
    const err = await managedUse(
      s,
      at(),
      async (h) => {
        calls++;
        await removeFakeSandbox(root, h.id);
        throw thrown;
      },
      signal(),
    ).catch((e: unknown) => e);
    expect(err).toBe(thrown);
    expect(calls).toBe(1);
    const rebuilt = await row();
    if (!rebuilt?.handle) throw new Error("expected the rebuilt instance");
    expect((rebuilt.handle as SandboxHandle).id).not.toBe(a.h.id);
    const next = await use(s);
    expect(next.h.id).toBe((rebuilt.handle as SandboxHandle).id);
    expect(next.info).toMatchObject({ restarted: true });
  });
});

describe("another holder rebuilt the sandbox (final review m5)", () => {
  it("a holder whose last instance was rebuilt by another holder gets restarted: true, once", async () => {
    const s = service();
    const child = randomUUID();
    const useAs = (holder?: string) =>
      managedUse(
        s,
        at(envId, orgId, holder ?? conversationId),
        async (h, _p, info) => ({ h, info }),
        signal(),
      );
    const first = await useAs();
    expect(first.info).toEqual({ fresh: true, restarted: false, roots: DEFAULT_SANDBOX_ROOTS });
    // a sub-agent joins the running sandbox: nothing was lost for it
    expect((await useAs(child)).info).toEqual({
      fresh: false,
      restarted: false,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
    // the instance is found gone during the sub-agent's use (outside a dispatched operation): it
    // rebuilds and is told
    const infos: unknown[] = [];
    await managedUse(
      s,
      at(envId, orgId, child),
      async (h, p, info, sig) => {
        infos.push(info);
        if (infos.length === 1) {
          await removeFakeSandbox(root, h.id);
          throw new SandboxGoneError(`fake sandbox ${h.id} is gone`);
        }
        return p.exec(h, { command: "true", timeoutMs: 5000, maxOutputBytes: 100, signal: sig });
      },
      signal(),
    );
    expect(infos.at(-1)).toEqual({ fresh: true, restarted: true, roots: DEFAULT_SANDBOX_ROOTS });
    // the parent's next use learns its processes are gone too, then not again
    expect((await useAs()).info).toEqual({
      fresh: false,
      restarted: true,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
    expect((await useAs()).info).toEqual({
      fresh: false,
      restarted: false,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
    expect((await useAs(child)).info).toEqual({
      fresh: false,
      restarted: false,
      roots: DEFAULT_SANDBOX_ROOTS,
    });
  });
});

describe("leftovers of interrupted creates and of other providers (fix round 1)", () => {
  const tiny: SandboxLimits = {
    cpu: 1,
    memoryMb: 1,
    diskMb: 1,
    maxCommandSeconds: 60,
  };
  const name = () => `cap-device-${envId}`;

  it("a create that crashed before its handle was recorded is destroyed by name; the file system stays", async () => {
    const s = service();
    // the provider built the instance, but the row is still creating (the kernel exited first)
    const p = provider as DeviceProvider;
    const destroy = vi.spyOn(p, "destroyByName");
    const fs = await p.createFileSystem({
      name: name(),
      limits: tiny,
      signal: signal(),
    });
    const h = await p.create({
      name: name(),
      limits: tiny,
      rules: { writeRoots: "instance", publicNetwork: { allowlist: [] }, privateHosts: [] },
      fileSystem: fs,
      signal: signal(),
      fence: { token: 0 },
    });
    await sql`INSERT INTO capybara.device_instances (device_id, org_id, provider, status,
        fs_handle, fs_status, last_used_at)
      VALUES (${envId}, ${orgId}, 'device-fake', 'creating', ${JSON.stringify(fs)}::jsonb, 'ready',
        now() - interval '30 days')`.execute(raw);
    expect(await s.destroyInactive(new Date())).toBe(1);
    expect(await fakeSandboxState(root, h.id)).toBeNull();
    expect(destroy.mock.calls.map(([resource]) => resource)).toEqual([name()]);
    expect(await fakeFileSystems(root)).toEqual([fs.id]);
  });

  it("the next use destroys an interrupted create's instance by name before it creates, and no work reaches it", async () => {
    // A create whose instance was built but never recorded (its prepare refused and the removal
    // could not be sent): the row stays creating with no handle, which owes the destroy.
    const s = service();
    const p = provider as DeviceProvider;
    const fs = await p.createFileSystem({ name: name(), limits: tiny, signal: signal() });
    const stale = await p.create({
      name: name(),
      limits: tiny,
      rules: { writeRoots: "instance", publicNetwork: { allowlist: [] }, privateHosts: [] },
      fileSystem: fs,
      signal: signal(),
      fence: { token: 0 },
    });
    await sql`INSERT INTO capybara.device_instances (device_id, org_id, provider, status,
        fs_handle, fs_status)
      VALUES (${envId}, ${orgId}, 'device-fake', 'creating', ${JSON.stringify(fs)}::jsonb,
        'ready')`.execute(raw);
    expect(await row()).toMatchObject({ status: "creating", handle: null });
    const spied = vi.spyOn(p, "destroyByName");
    const created = vi.spyOn(p, "create");
    const exec = vi.spyOn(p, "exec");
    const read = vi.spyOn(p, "readFile");
    const { h } = await use(s);
    expect(spied.mock.calls.map(([resource]) => resource)).toEqual([name()]);
    expect(spied.mock.invocationCallOrder[0]).toBeLessThan(
      created.mock.invocationCallOrder[0] ?? 0,
    );
    expect(await fakeSandboxState(root, stale.id)).toBeNull();
    expect(h.id).not.toBe(stale.id);
    await readIn(s, "a.txt");
    await managedUse(
      s,
      at(),
      (hh, pp, _i, sig) =>
        pp.exec(hh, { command: "true", timeoutMs: 5000, maxOutputBytes: 100, signal: sig }),
      signal(),
    );
    expect(exec).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    for (const [handle] of [...exec.mock.calls, ...read.mock.calls])
      expect((handle as SandboxHandle).id).not.toBe(stale.id);
  });

  describe("the every-minute pass over interrupted creates", () => {
    const rules = {
      writeRoots: "instance" as const,
      publicNetwork: { allowlist: [] },
      privateHosts: [],
    };
    /** An instance built under the name and a `creating` row without a handle, `age` old. */
    async function interrupted(age: string, device = envId) {
      const p = provider as DeviceProvider;
      const n = `cap-device-${device}`;
      const fs = await p.createFileSystem({ name: n, limits: tiny, signal: signal() });
      const h = await p.create({
        name: n,
        limits: tiny,
        rules,
        fileSystem: fs,
        signal: signal(),
        fence: { token: 0 },
      });
      await sql`INSERT INTO capybara.device_instances (device_id, org_id, provider, status,
          fs_handle, fs_status, last_used_at)
        VALUES (${device}, ${orgId}, 'device-fake', 'creating', ${JSON.stringify(fs)}::jsonb,
          'ready', now() - ${age}::interval)`.execute(raw);
      return h;
    }

    it("waits twice an isolated provider's create deadline", () => {
      expect(INTERRUPTED_CREATE_AFTER_MS).toBe(2 * deviceProviderCodec.methods.create.maxTimeoutMs);
    });

    it("destroys by name a creating row without a handle older than the threshold on the next tick", async () => {
      const s = service();
      const destroy = vi.spyOn(provider as DeviceProvider, "destroyByName");
      const h = await interrupted(`${(INTERRUPTED_CREATE_AFTER_MS + MIN) / 1000} seconds`);
      expect(await s.destroyInterruptedCreates()).toBe(1);
      expect(destroy.mock.calls.map(([resource]) => resource)).toEqual([name()]);
      expect(await fakeSandboxState(root, h.id)).toBeNull();
      expect(await row()).toMatchObject({ status: "destroyed", handle: null });
      // the file system stays for the next use
      expect((await row())?.fs_status).toBe("ready");
    });

    it("leaves a younger one (a create that may still run) alone", async () => {
      const s = service();
      const destroy = vi.spyOn(provider as DeviceProvider, "destroyByName");
      const h = await interrupted(`${(INTERRUPTED_CREATE_AFTER_MS - MIN) / 1000} seconds`);
      expect(await s.destroyInterruptedCreates()).toBe(0);
      expect(destroy).not.toHaveBeenCalled();
      expect(await fakeSandboxState(root, h.id)).not.toBeNull();
      expect(await row()).toMatchObject({ status: "creating", handle: null });
    });

    it("leaves a stale row whose file system is not ready to the file-system path", async () => {
      const s = service();
      const destroy = vi.spyOn(provider as DeviceProvider, "destroyByName");
      await sql`INSERT INTO capybara.device_instances (device_id, org_id, provider, status,
          last_used_at)
        VALUES (${envId}, ${orgId}, 'device-fake', 'creating', now() - interval '1 hour')`.execute(
        raw,
      );
      expect(await s.destroyInterruptedCreates()).toBe(0);
      expect(destroy).not.toHaveBeenCalled();
      expect(await row()).toMatchObject({ status: "creating", handle: null });
    });

    it("measures the age in database time, not the replica's clock", async () => {
      const s = service();
      await interrupted(`${(INTERRUPTED_CREATE_AFTER_MS - MIN) / 1000} seconds`);
      // a replica clock running far ahead changes nothing: the pass takes no clock
      const ahead = vi.spyOn(Date, "now").mockReturnValue(Date.now() + DAY);
      try {
        expect(await s.destroyInterruptedCreates()).toBe(0);
      } finally {
        ahead.mockRestore();
      }
      expect(await row()).toMatchObject({ status: "creating" });
    });

    it("retries a destroy whose outcome is unknown on the next tick", async () => {
      const s = service();
      const p = provider as DeviceProvider;
      const h = await interrupted("1 hour");
      const destroy = vi
        .spyOn(p, "destroyByName")
        .mockRejectedValueOnce(new Error("connection lost after the send"));
      expect(await s.destroyInterruptedCreates()).toBe(0);
      expect(await row()).toMatchObject({ status: "creating", handle: null });
      expect(await fakeSandboxState(root, h.id)).not.toBeNull();
      expect(await s.destroyInterruptedCreates()).toBe(1);
      expect(destroy).toHaveBeenCalledTimes(2);
      expect(await fakeSandboxState(root, h.id)).toBeNull();
      expect(await row()).toMatchObject({ status: "destroyed" });
    });

    it("counts an instance already gone at the provider (404) as destroyed", async () => {
      const s = service();
      const p = provider as DeviceProvider;
      const h = await interrupted("1 hour");
      await p.destroyByName(name(), signal(), { token: 0 });
      expect(await fakeSandboxState(root, h.id)).toBeNull();
      expect(await s.destroyInterruptedCreates()).toBe(1);
      expect(await row()).toMatchObject({ status: "destroyed", handle: null });
    });

    it("skips a device whose create holds the lease", async () => {
      const s = service();
      await interrupted("1 hour");
      // the lease a running create holds (the service's own leases, as another replica's would be)
      const leases = (s as unknown as { leases: SandboxLeases }).leases;
      const held = await leases.tryExclusive(envId);
      expect(held).not.toBeNull();
      try {
        expect(await s.destroyInterruptedCreates()).toBe(0);
      } finally {
        await held?.release();
      }
      expect(await row()).toMatchObject({ status: "creating" });
    });

    it("handles at most one sweep batch per tick", async () => {
      const s = service();
      const p = provider as DeviceProvider;
      const destroy = vi.spyOn(p, "destroyByName").mockResolvedValue(undefined);
      await sql`
        WITH d AS (
          INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id, provider)
          SELECT gen_random_uuid(), ${orgId}, 'personal', ${accountId}, 'device-fake'
          FROM generate_series(1, ${SWEEP_BATCH + 1}) RETURNING id
        )
        INSERT INTO capybara.device_instances (device_id, org_id, provider, status, fs_handle,
          fs_status, last_used_at)
        SELECT d.id, ${orgId}, 'device-fake', 'creating', jsonb_build_object('id', d.id::text),
          'ready', now() - interval '1 hour' FROM d
      `.execute(raw);
      expect(await s.destroyInterruptedCreates()).toBe(SWEEP_BATCH);
      expect(destroy).toHaveBeenCalledTimes(SWEEP_BATCH);
      expect(await s.destroyInterruptedCreates()).toBe(1);
      const left = await sql<{ n: number }>`SELECT count(*)::int AS n
        FROM capybara.device_instances WHERE status = 'creating'`.execute(raw);
      expect(left.rows[0]?.n).toBe(0);
    });
  });

  it("a file system whose handle was never recorded is destroyed by name when the device is deleted", async () => {
    const s = service();
    const p = provider as DeviceProvider;
    const destroy = vi.spyOn(p, "destroyFileSystemByName");
    await p.createFileSystem({
      name: name(),
      limits: tiny,
      signal: signal(),
    });
    await sql`INSERT INTO capybara.device_instances (device_id, org_id, provider, status)
      VALUES (${envId}, ${orgId}, 'device-fake', 'creating')`.execute(raw);
    await s.destroyDevice(envId);
    expect(destroy.mock.calls.map(([resource]) => resource)).toEqual([name()]);
    expect(await fakeFileSystems(root)).toEqual([]);
    expect(await row()).toBeUndefined();
  });

  it("a device is destroyed with its own provider while it is loaded, beside others; otherwise the deletion fails and the row stays for a retry", async () => {
    const oldRoot = await mkdtemp(join(tmpdir(), "cap-sandbox-old-"));
    const old = createFakeSandbox(oldRoot);
    const bind = (id: string) =>
      sql`UPDATE capybara.devices SET provider = 'sandbox-old' WHERE id = ${id}`.execute(raw);
    await bind(envId);
    const a = await use(service(() => old, "sandbox-old"));
    const both = service(undefined, undefined, {
      providers: () => [
        { plugin: "device-fake", version: "1.0.0", impl: provider as DeviceProvider },
        { plugin: "sandbox-old", version: "1.0.0", impl: old },
      ],
    });
    await both.destroyDevice(envId);
    expect(await fakeSandboxState(oldRoot, a.h.id)).toBeNull();
    expect(await fakeFileSystems(oldRoot)).toEqual([]);
    expect(await ops()).toEqual([]);
    expect(await row()).toBeUndefined();

    // its provider is installed but not loaded: nothing is destroyed, the row stays for a retry
    const sha = "b".repeat(64);
    await sql`INSERT INTO capybara.extension_packages
      (sha256, name, package_name, version, size, section, blob_store, source, source_ref)
      VALUES (${sha}, 'sandbox-old', '@test/plugin-sandbox-old', '1.0.0', 1, '{}'::jsonb, 'pg',
        'file', 'old.tgz')`.execute(raw);
    await sql`INSERT INTO capybara.extension_installs (name, sha256, version, source)
      VALUES ('sandbox-old', ${sha}, '1.0.0', 'file')`.execute(raw);
    const e2 = await newDevice();
    await bind(e2);
    const b = await use(
      service(() => old, "sandbox-old"),
      e2,
    );
    await expect(service().destroyDevice(e2)).rejects.toThrow(/sandbox-old/);
    expect(await row(e2)).toMatchObject({ provider: "sandbox-old" });
    expect(await fakeSandboxState(oldRoot, b.h.id)).toBe("running");
    expect(await ops()).toEqual([]);
    await rm(oldRoot, { recursive: true, force: true });
  });
});

describe("an instance row of another provider", () => {
  it("is refused as device.unavailable: nothing is taken over, created or destroyed", async () => {
    await sql`INSERT INTO capybara.device_instances (device_id, org_id, provider, status)
      VALUES (${envId}, ${orgId}, 'sandbox-old', 'creating')`.execute(raw);
    await expect(use(service())).rejects.toMatchObject({ code: "device.unavailable" });
    expect(await ops()).toEqual([]);
    expect(await fakeFileSystems(root)).toEqual([]);
    expect(await row()).toMatchObject({ provider: "sandbox-old", status: "creating" });
  });
});

describe("扫描失败的排在后面（fix round 1）", () => {
  it("休眠失败记 sweep_failed_at，成功后清空", async () => {
    let fail = true;
    const base = createFakeSandbox(root);
    const flaky: DeviceProvider = {
      ...base,
      suspend: async (h, sig) => {
        if (fail) throw new Error("daemon busy");
        return base.suspend(h, sig);
      },
    };
    const s = service(() => flaky);
    await use(s);
    expect(await s.suspendIdle(later(11 * MIN))).toBe(0);
    expect((await row())?.sweep_failed_at).not.toBeNull();
    fail = false;
    expect(await s.suspendIdle(later(11 * MIN))).toBe(1);
    expect(await row()).toMatchObject({ status: "suspended", sweep_failed_at: null });
  });
});

/** The scripts whose success moves a lease's renewal deadline (acquire, renew, downgrade). */
const DEADLINE_MOVES = new Set([
  ACQUIRE_SHARED,
  ACQUIRE_EXCLUSIVE,
  RENEW_SHARED_LEASE,
  DOWNGRADE_SHARED_LEASE,
]);

/**
 * Leases whose renewals fail with a Redis error once `fail()` is called (until then they pass
 * through, so a slow create or resume before `fn` runs never loses the lease). `lastMovedAt()` is
 * the send time of the last acquire, renewal or downgrade that succeeded: the deadline counts from
 * it, never from when `fn` started.
 */
const renewThrows = (ttlMs: number) => {
  let failing = false;
  let lastMovedAt = 0;
  const leases = sandboxLeasesFor({
    redis: new Proxy(redis, {
      get(t, k) {
        if (k === "eval") {
          return async (script: string, ...args: unknown[]) => {
            if (failing && script === RENEW_SHARED_LEASE) throw new Error("redis timeout");
            const sentAt = Date.now();
            // biome-ignore lint/suspicious/noExplicitAny: forwards the call unchanged
            const r = await (t.eval as any)(script, ...args);
            if (r === 1 && DEADLINE_MOVES.has(script)) lastMovedAt = Math.max(lastMovedAt, sentAt);
            return r;
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    }),
    log,
    ttlMs,
    pollMs: 20,
  });
  return {
    leases,
    fail: () => {
      failing = true;
    },
    lastMovedAt: () => lastMovedAt,
  };
};

describe("锁的防护（fix round 2）", () => {
  it("每次拿到锁都防护地把 generation 加一（运行中的路径也是）", async () => {
    const s = service();
    await use(s);
    const g1 = (await row())?.generation as number;
    await use(s);
    expect((await row())?.generation).toBe(g1 + 1);
  });

  it("B 拿锁之前就开始的过期休眠扫描：只靠 generation 防护也写不进 suspended", async () => {
    const s = service(undefined, undefined, { lockTtlMs: 300 });
    await use(s);
    const started = gates();
    const base = createFakeSandbox(root);
    const slow: DeviceProvider = {
      ...base,
      suspend: async (h) => {
        started.entered();
        // 故意不理 signal：模拟中止不及时的提供方
        await started.gate;
        return base.suspend(h, AbortSignal.timeout(5000));
      },
    };
    // the sweeper's lease never looks lost (renewals always succeed, the signal never aborts):
    // only the generation fence can stop it
    class BlindLeases extends SandboxLeases {
      override async tryExclusive(conv: string, o?: { token?: string; intent?: boolean }) {
        const l = await super.tryExclusive(conv, o);
        if (!l) return null;
        return {
          ...l,
          signal: new AbortController().signal,
          renew: async () => true,
          release: () => l.release(),
          downgrade: () => l.downgrade(),
        };
      }
    }
    const blind = sandboxLeasesFor({ redis, log, ttlMs: 300, pollMs: 20 }, BlindLeases);
    const failures: unknown[] = [];
    const sweeper = service(() => slow, undefined, {
      lockTtlMs: 300,
      leases: blind,
      log: {
        info() {},
        warn: (m: string, f?: Record<string, unknown>) => {
          if (m === "sandbox maintenance failed; will retry") failures.push(f?.err);
        },
      },
    });
    const sweep = sweeper.suspendIdle(later(11 * MIN));
    await started.inside;
    // the sweeper's lease expires; B takes a lease and uses the running sandbox
    await redis.del(lockKey());
    const b = await use(s);
    expect(b.info).toEqual({ fresh: false, restarted: false, roots: DEFAULT_SANDBOX_ROOTS });
    started.release();
    expect(await sweep).toBe(0);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toBeInstanceOf(SandboxLockLostError);
    expect((failures[0] as SandboxLockLostError).reason).toBe("generation");
    expect((await row())?.status).toBe("running");
  });

  it("休眠途中锁丢失：中止提供方调用的 signal", async () => {
    const s = service(undefined, undefined, { lockTtlMs: 300 });
    await use(s);
    const started = gates();
    let seen: AbortSignal | undefined;
    const base = createFakeSandbox(root);
    const slow: DeviceProvider = {
      ...base,
      suspend: async (_h, sig) => {
        seen = sig;
        started.entered();
        await waitAborted(sig);
        throw sig.reason;
      },
    };
    const sweeper = service(() => slow, undefined, { lockTtlMs: 300 });
    const sweep = sweeper.suspendIdle(later(11 * MIN));
    await started.inside;
    await redis.set(lockKey(), "someone-else");
    expect(await sweep).toBe(0);
    expect(seen?.aborted).toBe(true);
    expect((await row())?.status).toBe("running");
  });

  it("renewals keep failing: no successful renewal before the deadline is a lost lease and aborts fn's signal", async () => {
    const r = renewThrows(300);
    const s = service(undefined, undefined, { leases: r.leases });
    const reason = await managedUse(
      s,
      at(),
      async (_h, _p, _info, sig) => {
        // renewals start failing only now: how long the create took before fn decides nothing
        r.fail();
        await waitAborted(sig);
        return sig.reason;
      },
      signal(),
    );
    expect((reason as Error).name).toBe("SandboxLockLostError");
  });

  it("renewals keep failing: fn's signal aborts after 2/3 of the TTL, before the key expires", async () => {
    const ttl = 1500;
    const r = renewThrows(ttl);
    const s = service(undefined, undefined, { leases: r.leases });
    const elapsed = await managedUse(
      s,
      at(),
      async (_h, _p, _info, sig) => {
        r.fail();
        await waitAborted(sig);
        // measured from the last renewal that succeeded: the deadline counts from its send time
        return Date.now() - r.lastMovedAt();
      },
      signal(),
    );
    expect(elapsed).toBeGreaterThanOrEqual(800);
    expect(elapsed).toBeLessThan(ttl);
  });

  it("组织不符的错误信息不带别的组织 id", async () => {
    const s = service();
    await use(s);
    const other = await newOrg();
    const err = (await use(s, envId, other).catch((e: unknown) => e)) as ApiError;
    expect(err.code).toBe("device.not_found");
    expect(err.message).not.toContain(orgId);
  });
});

describe("被内核之外的原因停掉（fix wave S2 I1）", () => {
  it("the next command restarts an externally suspended instance with its files intact", async () => {
    const s = service();
    const { h } = await use(s);
    await managedUse(
      s,
      at(),
      (hh, p, _i, sig) => p.writeFile(hh, "/workspace/a.txt", new TextEncoder().encode("a"), sig),
      signal(),
    );
    // The idle scan lost its lease after suspending but before updating the row.
    await provider?.suspend(h, signal());
    expect(await fakeSandboxState(root, h.id)).toBe("suspended");
    expect((await row())?.status).toBe("running");
    const out = await managedUse(
      s,
      at(),
      async (hh, p, info, sig) => ({
        info,
        r: await p.exec(hh, {
          command: "cat /workspace/a.txt",
          timeoutMs: 5000,
          maxOutputBytes: 100,
          signal: sig,
        }),
      }),
      signal(),
    );
    expect(out.info).toEqual({ fresh: false, restarted: false, roots: DEFAULT_SANDBOX_ROOTS });
    expect(out.r.stdout).toBe("a");
    expect(await fakeSandboxState(root, h.id)).toBe("running");
    expect(await ops("resume")).toHaveLength(0);
    expect(await ops("create")).toHaveLength(1);
  });
});

describe("taking over from a crashed holder", () => {
  /** A crashed holder's record: no lease, not expired. */
  const deadHolder = async (tag = "dead-holder") => {
    await redis.hset(`capk:sandbox-holders:${envId}`, tag, Date.now() + 600_000);
    await redis.pexpire(`capk:sandbox-holders:${envId}`, 600_000);
  };

  it("a holder records itself in capk:sandbox-holders:<conv> (with a TTL) while it runs and removes the record after; a normal handover kills nothing", async () => {
    const s = service();
    const holdersKey = `capk:sandbox-holders:${envId}`;
    let seen: { n: number; ttl: number } = { n: 0, ttl: 0 };
    await managedUse(
      s,
      at(),
      async () => {
        seen = { n: await redis.hlen(holdersKey), ttl: await redis.pttl(holdersKey) };
      },
      signal(),
    );
    expect(seen.n).toBe(1);
    expect(seen.ttl).toBeGreaterThan(config.sandbox.limits.maxCommandSeconds * 1000);
    expect(await redis.hlen(holdersKey)).toBe(0);
    // there is no single "sandbox in use" marker
    expect(await redis.keys("capk:sandbox-busy:*")).toEqual([]);
    await use(s);
    expect(await ops("kill-all")).toHaveLength(0);
    expect(await ops("kill-tagged")).toHaveLength(0);
  });

  it("a crashed holder's record on a freshly created instance is owed, revoked and forgotten, never killed", async () => {
    const owed: string[][] = [];
    const revoked: string[][] = [];
    const s = service(undefined, undefined, {
      operationIntents: {
        oweHolderRevocations: async (_env, tokens) => void owed.push([...tokens]),
        revokeHolders: async (_env, tokens) => void revoked.push([...tokens]),
      },
    });
    await deadHolder();
    const { info } = await use(s);
    expect(info.fresh).toBe(true);
    expect(owed).toEqual([["dead-holder"]]);
    expect(revoked).toEqual([["dead-holder"]]);
    expect(await ops("kill-all")).toHaveLength(0);
    expect(await ops("kill-tagged")).toHaveLength(0);
    expect(await redis.exists(`capk:sandbox-holders:${envId}`)).toBe(0);
  });

  it("a failing inline revocation is only warned after it is owed; fn still runs", async () => {
    const s = service(undefined, undefined, {
      operationIntents: {
        revokeHolders: async () => {
          throw new Error("database unavailable");
        },
      },
    });
    await use(s);
    await deadHolder();
    const r = await managedUse(s, at(), async () => "ran", signal());
    expect(r).toBe("ran");
    expect(warned).toContain(
      "cannot revoke a crashed sandbox holder's operations now; a worker retries",
    );
    // owed already: the record is forgotten
    expect(await redis.exists(`capk:sandbox-holders:${envId}`)).toBe(0);
  });
});

function owedCommand(h: SandboxHandle, method: "exec" | "background", tag: string) {
  return {
    org_id: orgId,
    instance_id: h.id,
    provider: "device-fake",
    legacy: false,
    method,
    tag,
  } as OperationIntent;
}

describe("a resume revokes exactly, never killAll (B-1)", () => {
  it("an unconfirmed stop blocks resume and leaves the command owed", async () => {
    const failing: DeviceProvider = {
      ...createFakeSandbox(root),
      kill: async () => ({ killed: [], stopped: [] }),
    };
    let original: SandboxHandle;
    const acked: string[] = [];
    const s = service(() => failing, undefined, {
      operationIntents: {
        owedRevocations: async () => [
          owedCommand(original, "exec", deviceExecTag(Date.now(), randomUUID())),
        ],
        originalHandle: async () => original,
        acknowledgeRevocation: async (intent) => {
          acked.push(intent.tag);
          return true;
        },
      },
    });
    original = (await use(s)).h;
    expect(await s.suspendIdle(later(DAY))).toBe(1);
    await expect(managedUse(s, at(), async () => "ran", signal())).rejects.toThrow(
      "exact command stop",
    );
    expect(await ops("resume")).toHaveLength(0);
    expect((await row())?.status).toBe("suspended");
    expect(acked).toEqual([]);
  });

  it("verifies both stops before resume and leaves background settlement to the worker", async () => {
    const order: string[] = [];
    const base = createFakeSandbox(root);
    let original: SandboxHandle;
    const exec = deviceExecTag(Date.now(), randomUUID());
    const background = deviceExecTag(Date.now(), randomUUID());
    const acknowledged = new Set<string>();
    const spy: DeviceProvider = {
      ...base,
      kill: async (h, { tags }) => {
        expect(h.id).toBe(original.id);
        order.push(`stop ${tags.join(",")}`);
        return { killed: [], stopped: [...tags] };
      },
      resume: async (...args) => {
        order.push("resume");
        return base.resume(...args);
      },
    };
    const s = service(() => spy, undefined, {
      operationIntents: {
        revokeIncarnation: async (_env, inst) => void order.push(`incarnation ${inst.provider}`),
        owedRevocations: async () =>
          [
            owedCommand(original, "exec", exec),
            owedCommand(original, "background", background),
          ].filter((intent) => !acknowledged.has(intent.tag)),
        originalHandle: async () => original,
        verifyReply: async (intent) => void order.push(`verified ${intent.tag}`),
        acknowledgeRevocation: async (intent) => {
          acknowledged.add(intent.tag);
          order.push(`ack ${intent.tag}`);
          return true;
        },
      },
    });
    original = (await use(s)).h;
    expect(await s.suspendIdle(later(DAY))).toBe(1);
    await managedUse(s, at(), async () => void order.push("fn"), signal());
    expect(order).toEqual([
      "incarnation device-fake",
      `stop ${exec}`,
      `verified ${exec}`,
      `ack ${exec}`,
      `stop ${background}`,
      `verified ${background}`,
      "resume",
      "incarnation device-fake",
      // Inline delivery retries only the background stop still owed to the worker.
      `stop ${background}`,
      `verified ${background}`,
      "fn",
    ]);
    expect(await ops("kill-all")).toHaveLength(0);
    // later uses of the running instance revoke nothing more
    order.length = 0;
    await use(s);
    expect(order).toEqual([]);
  });

  it("a resume whose revocation cannot be recorded fails closed and stays suspended", async () => {
    let revocations = 0;
    const s = service(undefined, undefined, {
      operationIntents: {
        revokeIncarnation: async () => {
          if (++revocations === 2) throw new Error("database unavailable");
        },
      },
    });
    const { h } = await use(s);
    expect(await s.suspendIdle(later(DAY))).toBe(1);
    await expect(managedUse(s, at(), async () => "ran", signal())).rejects.toThrow(
      "database unavailable",
    );
    expect((await row())?.status).toBe("suspended");
    // the instance the resume started is suspended again, as its row says
    expect(await ops("resume")).toHaveLength(1);
    expect(await ops("suspend")).toHaveLength(2);
    expect(await fakeSandboxState(root, h.id)).toBe("suspended");
    expect(await ops("kill-all")).toHaveLength(0);
  });

  it("a failed quarantine suspend destroys the instance and preserves the revocation error", async () => {
    const base = createFakeSandbox(root);
    let suspends = 0;
    const flaky: DeviceProvider = {
      ...base,
      suspend: async (h, sig) => {
        // the sweep's suspend works, the one after the failed revocation does not
        if (++suspends > 1) throw new Error("suspend failed");
        return base.suspend(h, sig);
      },
    };
    let revocations = 0;
    const s = service(() => flaky, undefined, {
      operationIntents: {
        revokeIncarnation: async () => {
          if (++revocations === 2) throw new Error("database unavailable");
        },
      },
    });
    await use(s);
    expect(await s.suspendIdle(later(DAY))).toBe(1);
    await expect(managedUse(s, at(), async () => "ran", signal())).rejects.toThrow(
      "database unavailable",
    );
    expect((await row())?.status).toBe("destroyed");
  });
});

describe("a shared call refused for its device's network (#2312 C4b, amendment A)", () => {
  /**
   * A provider whose device network can diverge from its confirmed publication, as the Docker
   * transport's proxy can (missing, crashed): a call from a use (`fn`) refuses while it diverges,
   * the kernel's own call outside it (the exclusive republication) publishes it again.
   */
  function diverging(o: { failRepublish?: boolean; staysDiverged?: boolean } = {}) {
    const base = createFakeSandbox(root);
    const state = { diverged: false, inFn: false, republishes: 0, refusals: 0 };
    const gate = () => {
      if (!state.diverged) return;
      if (state.inFn) {
        state.refusals++;
        throw new NetworkRepublishRequiredError({ allowlist: [] }, "1");
      }
      state.republishes++;
      if (o.failRepublish) throw new Error("the engine refused the proxy create");
      if (!o.staysDiverged) state.diverged = false;
    };
    const wrapped: DeviceProvider = {
      ...base,
      stat: async (h, input, sig) => {
        gate();
        return base.stat(h, input, sig);
      },
      readFile: async (h, input, sig) => {
        gate();
        return base.readFile(h, input, sig);
      },
      writeFile: async (h, input, sig) => {
        gate();
        return base.writeFile(h, input, sig);
      },
      exec: async (h, input, sig) => {
        gate();
        return base.exec(h, input, sig);
      },
      startBackground: async (h, input, sig) => {
        gate();
        return base.startBackground(h, input, sig);
      },
    };
    return { wrapped, state };
  }
  /** One use whose `fn` runs with the state's `inFn` set (its calls are the shared ones). */
  function inUse<T>(
    s: SandboxService,
    state: { inFn: boolean },
    fn: Parameters<typeof managedUse<T>>[2],
    invocation = testOperationInvocation(at()),
  ) {
    return s.withOperations(
      at(),
      invocation,
      async (h, p, info, sig) => {
        state.inFn = true;
        try {
          return await fn(h, p, info, sig);
        } finally {
          state.inFn = false;
        }
      },
      signal(),
    );
  }
  const exec = (h: SandboxHandle, p: HeldProvider, sig: AbortSignal) =>
    p.exec(h, { command: "echo ok", timeoutMs: 5000, maxOutputBytes: 1000, signal: sig });

  it("a read: one exclusive republication, then the use runs once more and succeeds", async () => {
    const { wrapped, state } = diverging();
    const s = service(() => wrapped);
    await writeIn(s, "a.txt", "hi");
    state.diverged = true;
    let calls = 0;
    const body = await inUse(s, state, async (h, p, _i, sig) => {
      calls++;
      const r = await p.readFile(h, "/workspace/a.txt", { maxBytes: 100, signal: sig });
      return r === null ? null : new TextDecoder().decode(r.data);
    });
    expect(body).toBe("hi");
    expect(calls).toBe(2);
    expect(state).toMatchObject({ republishes: 1, refusals: 1 });
  });

  it("a read refused again after the republication: the second refusal is thrown, no loop", async () => {
    const { wrapped, state } = diverging({ staysDiverged: true });
    const s = service(() => wrapped);
    await use(s);
    state.diverged = true;
    let calls = 0;
    const err = await inUse(s, state, async (h, p, _i, sig) => {
      calls++;
      return p.stat(h, "/workspace", sig);
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkRepublishRequiredError);
    expect(err).toMatchObject({
      message: expect.stringMatching(/^Nothing ran.*Run the call again\.$/),
    });
    expect(calls).toBe(2);
    expect(state).toMatchObject({ republishes: 1, refusals: 2 });
  });

  it.each(["exec", "backgroundStart", "writeFile"] as const)(
    "%s: settled not sent after the republication; the next call runs at once, nothing republished",
    async (method) => {
      const { wrapped, state } = diverging();
      const s = service(() => wrapped);
      await use(s);
      state.diverged = true;
      let task = 0;
      const run = (h: SandboxHandle, p: HeldProvider, sig: AbortSignal) =>
        method === "exec"
          ? exec(h, p, sig)
          : method === "backgroundStart"
            ? p.backgroundStart(h, {
                command: "sleep 1",
                cwd: "/workspace",
                timeoutMs: 5000,
                maxOutputBytes: 1000,
                signal: sig,
                taskId: `bt_aaaaa${"bcdefg"[++task]}`,
                outputPath: `/workspace/.out/task${task}.log`,
                retainUntilMs: Date.now() + 3_600_000,
              })
            : p.writeFile(h, "/workspace/b.txt", text("b"), sig).then(() => "written");
      let calls = 0;
      const err = await inUse(s, state, async (h, p, _i, sig) => {
        calls++;
        return run(h, p, sig);
      }).catch((e: unknown) => e);
      // nothing ran, and the model is told to run the call again; the identity is consumed
      expect(err).toBeInstanceOf(NetworkNotSentError);
      expect((err as Error).message).toBe(NETWORK_CONSUMED_TEXT);
      expect(calls).toBe(1);
      // the republication finished before the answer
      expect(state).toMatchObject({ republishes: 1, refusals: 1, diverged: false });
      // the model's next call runs on its first try
      const next = await inUse(s, state, async (h, p, _i, sig) => run(h, p, sig));
      expect(next).toMatchObject(
        method === "exec"
          ? { stdout: "ok\n" }
          : method === "backgroundStart"
            ? { startedAt: expect.any(String) }
            : {},
      );
      expect(state).toMatchObject({ republishes: 1, refusals: 1 });
      // (a replay of the consumed identity: the real ledger, managed-device-context.test.ts)
      expect(state).toMatchObject({ republishes: 1, refusals: 1 });
    },
  );

  it.each(["read", "exec"] as const)(
    "a failed republication (%s): nothing ran, the network is not restored, no second attempt",
    async (kind) => {
      const { wrapped, state } = diverging({ failRepublish: true });
      const s = service(() => wrapped);
      await use(s);
      state.diverged = true;
      let calls = 0;
      const err = await inUse(s, state, async (h, p, _i, sig) => {
        calls++;
        return kind === "read" ? p.stat(h, "/workspace", sig) : exec(h, p, sig);
      }).catch((e: unknown) => e);
      // a read has no ledger row: it may say the restore failed; a consumed call keeps the one
      // neutral text it recorded before the republication
      expect(err).toBeInstanceOf(DeviceRequestNotSentError);
      expect((err as Error).message).toBe(
        kind === "read" ? NETWORK_NOT_RESTORED_TEXT : NETWORK_CONSUMED_TEXT,
      );
      expect(calls).toBe(1);
      expect(state).toMatchObject({ republishes: 1, refusals: 1 });
      expect(warned).toContain(
        "cannot republish the device's network; it has no egress until then",
      );
    },
  );
});
