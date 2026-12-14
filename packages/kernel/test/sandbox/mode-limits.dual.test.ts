import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StaleFenceError } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { createDb } from "../../src/db/pool.js";
import { SandboxLeases } from "../../src/sandbox/leases.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { createFakeSandbox, readFakeSandboxOps } from "../fixtures/plugins/device-fake/index.js";
import { fakeNetwork } from "../fixtures/plugins/device-fake/v2.js";
import { managedUseOn } from "../helpers/managed-calls.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";
import { enableFakeProvider } from "../helpers/sandbox.js";

/** Two replicas share PostgreSQL, Redis, and the provider's durable network policy. */
const SANDBOX_FAKE = fileURLToPath(
  new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
);

let pgc: TestContainer;
let rdc: TestContainer;
let root: string;
const kernels: TestKernel[] = [];
let raw: ReturnType<typeof createDb>;
let redis: Redis;

const cfg = () =>
  KernelConfigSchema.parse({
    db: { url: pgc.url, poolMax: 5 },
    redis: { url: rdc.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
    marketplaces: { official: { enabled: false } },
    http: { port: 0 },
    roles: ["api"],
    extensions: [SANDBOX_FAKE],
    extensionConfig: { "device-fake": { root } },
    extensionPermissions: { autoApprove: true },
  });

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis()]);
  root = await mkdtemp(join(tmpdir(), "cap-sandbox-modes-dual-"));
  raw = createDb(pgc.url, 2);
  redis = new Redis(rdc.url);
  kernels.push(await startKernel(cfg()));
  kernels.push(await startKernel(cfg()));
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const k of kernels) await k.close();

  redis?.disconnect();
  await raw?.destroy();
  if (root) await rm(root, { recursive: true, force: true });

  await Promise.all([pgc?.stop(), rdc?.stop()]);
});

/**
 * An org, a member account, its device and `use`: one managed use of the device on a replica, as
 * a tool call of a new root conversation of the account bound to the device.
 */
async function seed() {
  const accountId = randomUUID();
  const orgId = randomUUID();
  const deviceId = randomUUID();
  const agentId = randomUUID();
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES (${accountId}, 'U')`.execute(
    raw,
  );
  await sql`INSERT INTO capybara.orgs (id, slug, name, created_by)
    VALUES (${orgId}, ${`o-${orgId.slice(0, 8)}`}, 'O', ${accountId})`.execute(raw);
  await sql`INSERT INTO capybara.memberships (org_id, account_id, role)
    VALUES (${orgId}, ${accountId}, 'owner')`.execute(raw);
  await enableFakeProvider(raw, orgId);
  await sql`INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id, provider)
    VALUES (${deviceId}, ${orgId}, 'personal', ${accountId}, 'device-fake')`.execute(raw);
  await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
    VALUES (${agentId}, ${orgId}, ${accountId}, 'org', 1)`.execute(raw);
  const use = async <T>(k: TestKernel, fn: Parameters<typeof managedUseOn<T>>[3]): Promise<T> => {
    const conversationId = randomUUID();
    await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id,device_id)
      VALUES (${conversationId}, ${orgId}, ${agentId}, ${accountId},${deviceId})`.execute(raw);
    return managedUseOn(
      k,
      raw,
      {
        orgId,
        deviceId,
        holderConversationId: conversationId,
        actor: { accountId, conversationId },
      },
      fn,
    );
  };
  return { orgId, accountId, deviceId, use };
}

/** Resolves once `k` tried for the device's exclusive lease and found it held (it now waits). */
function exclusiveRefused(k: TestKernel): Promise<void> {
  const leases = k.app.get(SandboxLeases);
  const original = leases.tryExclusive.bind(leases);
  return new Promise<void>((resolve) => {
    vi.spyOn(leases, "tryExclusive").mockImplementation(async (...args) => {
      const lease = await original(...args);
      if (lease === null) resolve();
      return lease;
    });
  });
}

const setAutoMode = (orgId: string, mode: "allowed" | "off") =>
  sql`UPDATE capybara.orgs SET settings = ${JSON.stringify({
    outsideSandbox: mode,
    deviceNetwork: mode === "off" ? { ceiling: "allowlist" } : { default: "open" },
  })}::jsonb
    WHERE id = ${orgId}`.execute(raw);

describe("device modes (two replicas)", () => {
  it("a mode changed while both replicas use the device is applied once; both then use the updated instance", async () => {
    const [k1, k2] = kernels as [TestKernel, TestKernel];
    const { orgId, deviceId, use: useOn } = await seed();
    const use = (k: TestKernel) => useOn(k, async (h, _p, info) => ({ h, info }));
    const first = await use(k1);
    expect(first.info.fresh).toBe(true);

    // the org route writes the setting on one replica; the next uses read it from PG
    await setAutoMode(orgId, "off");

    const [a, b] = await Promise.all([use(k1), use(k2)]);
    expect(a.h.id).toBe(first.h.id);
    expect(b.h.id).toBe(first.h.id);
    expect(a.h.networkFence).toEqual(b.h.networkFence);
    expect(a.h.networkFence?.token).toBeGreaterThan(first.h.networkFence?.token ?? 0);
    const ops = (await readFakeSandboxOps(root)).filter((o) => o[1] === first.h.id);
    expect(ops.filter((o) => o[0] === "stat")).toHaveLength(1);
    expect(ops.filter((o) => o[0] === "create")).toHaveLength(1);
    expect(fakeNetwork(root, first.h.id)).toEqual({ allowlist: expect.any(Array) });
    const row = await sql<{ instance_limits: unknown }>`SELECT instance_limits
      FROM capybara.device_instances WHERE device_id = ${deviceId}`.execute(raw);
    expect(row.rows[0]?.instance_limits).toMatchObject({
      mode: "sandbox",
      network: { kind: "allowlist" },
    });
  });

  it("a replica that read a mode before waiting applies the mode read under the lease", async () => {
    const [k1, k2] = kernels as [TestKernel, TestKernel];
    const { orgId, deviceId, use } = await seed();
    const first = await use(k1, async (h) => h);

    // replica 1 holds the instance (a shared lease) while replica 2 reads the new mode and waits
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let entered = () => {};
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    const holder = use(k1, async () => {
      entered();
      await held;
    });
    await inside;
    await setAutoMode(orgId, "off");
    const waiting = exclusiveRefused(k2);
    const waiter = use(k2, async (h, _p, info) => ({ h, info }));
    await waiting;
    release();
    await holder;
    const again = await waiter;
    expect(again.h.id).toBe(first.id);
    expect(again.info).toMatchObject({ fresh: false, restarted: false });
    expect(fakeNetwork(root, first.id)).toEqual({ allowlist: expect.any(Array) });
    const row = await sql<{ instance_limits: unknown }>`SELECT instance_limits
      FROM capybara.device_instances WHERE device_id = ${deviceId}`.execute(raw);
    expect(row.rows[0]?.instance_limits).toMatchObject({
      mode: "sandbox",
      network: { kind: "allowlist" },
    });
  });

  it("a successor republishes matching limits when a lost holder left a widening pending", async () => {
    const [a, b] = kernels as [TestKernel, TestKernel];
    const { orgId, deviceId, use } = await seed();
    const plugin = "@fence-test";
    const base = createFakeSandbox(root);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let rejected = false;
    a.app.get(DeviceProviders).register({
      plugin,
      version: "test",
      impl: {
        ...base,
        async stat(h, args) {
          entered();
          await gate;
          // Simulate an already sent operation arriving after its caller lost the lease.
          try {
            return await base.stat(h, args, AbortSignal.timeout(30000));
          } catch (error) {
            rejected = error instanceof StaleFenceError;
            throw error;
          }
        },
      },
    });
    b.app.get(DeviceProviders).register({ plugin, version: "test", impl: createFakeSandbox(root) });
    await sql`UPDATE capybara.devices SET provider=${plugin} WHERE id=${deviceId}`.execute(raw);
    await setAutoMode(orgId, "off");
    const first = await use(a, async (h) => h);
    const initial = fakeNetwork(root, first.id);
    expect(initial).toMatchObject({ allowlist: expect.any(Array) });
    await setAutoMode(orgId, "allowed");
    const delayed = use(a, async (h) => h);
    const failed = expect(delayed).rejects.toThrow();
    try {
      await Promise.race([inside, delayed]);
      await setAutoMode(orgId, "off");
      await redis.del(`capk:sandbox:${deviceId}`, `capk:sandbox-users:${deviceId}`);
      const next = await use(b, async (h) => h);
      expect(next.id).toBe(first.id);
      expect(next.networkFence?.token).toBeGreaterThan(first.networkFence?.token ?? 0);
    } finally {
      release();
      await failed;
    }
    expect(rejected).toBe(true);
    expect(fakeNetwork(root, first.id)).toEqual(initial);
    const result = await sql<{
      instance_limits: Record<string, unknown>;
    }>`SELECT instance_limits FROM capybara.device_instances WHERE device_id=${deviceId}`.execute(
      raw,
    );
    expect(result.rows[0]?.instance_limits).toMatchObject({ network: { kind: "allowlist" } });
    expect(result.rows[0]?.instance_limits.pending).toBeUndefined();
  });

  it.each(["before", "after"] as const)(
    "a delayed open publication landing %s a peer narrowing cannot leave the device open",
    async (order) => {
      const [a, b] = kernels as [TestKernel, TestKernel];
      const { orgId, use } = await seed();
      const first = await use(a, async (h) => h);
      const sender = createFakeSandbox(root);
      const publish = () =>
        sender.stat(
          first,
          {
            path: "/workspace",
            rules: { writeRoots: "instance", publicNetwork: "open", privateHosts: [] },
          },
          AbortSignal.timeout(30000),
        );
      expect(fakeNetwork(root, first.id)).toBe("open");
      await setAutoMode(orgId, "off");
      if (order === "before") await publish();
      const next = await use(b, async (h) => h);
      expect(next.id).toBe(first.id);
      expect(next.networkFence?.token).toBeGreaterThan(first.networkFence?.token ?? 0);
      if (order === "after") await expect(publish()).rejects.toBeInstanceOf(StaleFenceError);
      expect(fakeNetwork(root, first.id)).toEqual({ allowlist: expect.any(Array) });
      expect((await use(a, async (h) => h)).networkFence).toEqual(next.networkFence);
      expect(
        (await readFakeSandboxOps(root)).filter((o) => o[0] === "create" && o[1] === first.id),
      ).toHaveLength(1);
    },
  );
});
