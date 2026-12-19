import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type KernelConfig, KernelConfigSchema } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { WORKER_AUTHORITY } from "../../src/sandbox/device-call-authority.js";
import type { SandboxService } from "../../src/sandbox/sandbox.service.js";
import {
  createFakeSandbox,
  fakeSandboxState,
  readFakeSandboxOps,
} from "../fixtures/plugins/device-fake/index.js";
import { truncateTables } from "../helpers/db.js";
import { managedUse, sandboxLeasesFor, sandboxServiceFor, seedDevice } from "../helpers/sandbox.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

/**
 * Background Bash support in the sandbox service (spec 2026-11-05-background-bash-design §4.3):
 * the non-resuming `ifRunning` and `currentInstance`.
 */

let pgc: TestContainer;
let rdc: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let config: KernelConfig;
let root: string;
let seed: Awaited<ReturnType<typeof seedConversation>>;
let envId: string;
/** Provider calls seen through the spy: `create` / `resume` and every exec command. */
let calls: string[];
let execs: string[];

const signal = () => AbortSignal.timeout(30_000);
const DAY = 24 * 3600_000;

/** The fake sandbox with its lifecycle calls and exec commands recorded. */
function spied(impl: DeviceProvider): DeviceProvider {
  const w = Object.create(impl) as DeviceProvider;
  w.create = (args) => {
    calls.push("create");
    return impl.create(args);
  };
  w.resume = (h, args, s) => {
    calls.push("resume");
    return impl.resume(h, args, s);
  };
  w.exec = (h, args, s) => {
    execs.push(args.command);
    return impl.exec(h, args, s);
  };
  w.kill = (h, args, s) => {
    calls.push("kill");
    return impl.kill(h, args, s);
  };
  return w;
}

let provider: DeviceProvider;
const service = (): SandboxService =>
  sandboxServiceFor({
    db,
    redis,
    providers: () => [{ plugin: "device-fake", version: "1.0.0", impl: provider }],
    config: () => config,
    log: {},
    lockPollMs: 20,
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
  if (root) await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await redis.flushdb();
  await truncateTables(
    raw,
    "capybara.device_instances, capybara.devices, capybara.accounts, capybara.orgs",
  );
  if (root) await rm(root, { recursive: true, force: true });
  root = await mkdtemp(join(tmpdir(), "cap-if-running-"));
  calls = [];
  execs = [];
  provider = spied(createFakeSandbox(root));
  config = KernelConfigSchema.parse({
    db: { url: pgc.url },
    redis: { url: rdc.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
  });
  seed = await seedConversation(raw);
  envId = await seedDevice(raw, seed.orgId, seed.accountId);
});

/** The device of the sandbox (the lease key). */
const env = () => envId;
const conv = () => seed.conversationId;
const actor = () => ({ accountId: seed.accountId, conversationId: conv() });
const use = (s: SandboxService) =>
  managedUse(
    s,
    { orgId: seed.orgId, deviceId: env(), holderConversationId: conv(), actor: actor() },
    async (h) => h,
    signal(),
  );
const row = () =>
  db.selectFrom("device_instances").selectAll().where("device_id", "=", env()).executeTakeFirst();

describe("currentInstance", () => {
  it("is null without a sandbox, the instance's created_at while it runs or is suspended", async () => {
    const s = service();
    expect(await s.currentInstance(env())).toBeNull();
    await use(s);
    const r = await row();
    expect(await s.currentInstance(env())).toEqual({
      createdAt: r?.created_at,
      provider: "device-fake",
    });
    expect(await s.suspendIdle(new Date(Date.now() + DAY))).toBe(1);
    expect(await s.currentInstance(env())).toEqual({
      createdAt: r?.created_at,
      provider: "device-fake",
    });
    await s.destroyInactive(new Date(Date.now() + 30 * DAY));
    expect(await s.currentInstance(env())).toBeNull();
  });
});

describe("ifRunning", () => {
  it("returns not_running without a sandbox and never creates one", async () => {
    const s = service();
    let ran = false;
    const r = await s.ifRunning(
      env(),
      { createdAt: new Date(), authority: WORKER_AUTHORITY },
      async () => {
        ran = true;
      },
    );
    expect(r).toEqual({ kind: "not_running", status: "gone" });
    expect(ran).toBe(false);
    expect(await row()).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("on a suspended sandbox returns not_running, leaves it suspended, creates and resumes nothing", async () => {
    const s = service();
    const h = await use(s);
    const instance = await s.currentInstance(env());
    expect(await s.suspendIdle(new Date(Date.now() + DAY))).toBe(1);
    calls = [];
    execs = [];
    let ran = false;
    const r = await s.ifRunning(
      env(),
      { ...(instance as { createdAt: Date }), authority: WORKER_AUTHORITY },
      async () => {
        ran = true;
      },
    );
    expect(r).toEqual({ kind: "not_running", status: "suspended" });
    expect(ran).toBe(false);
    expect((await row())?.status).toBe("suspended");
    expect(await fakeSandboxState(root, h.id)).toBe("suspended");
    expect(calls).toEqual([]);
    expect(execs).toEqual([]);
    expect((await readFakeSandboxOps(root)).filter((o) => o[0] === "autostart")).toEqual([]);
  });

  it("on a destroyed sandbox returns not_running with the row's status", async () => {
    const s = service();
    await use(s);
    const instance = await s.currentInstance(env());
    await s.destroyInactive(new Date(Date.now() + 30 * DAY));
    let ran = false;
    const r = await s.ifRunning(
      env(),
      { ...(instance as { createdAt: Date }), authority: WORKER_AUTHORITY },
      async () => {
        ran = true;
      },
    );
    expect(r).toEqual({ kind: "not_running", status: "destroyed" });
    expect(ran).toBe(false);
  });

  it("with a stale createdAt returns other_instance and does not run fn", async () => {
    const s = service();
    await use(s);
    const instance = await s.currentInstance(env());
    const stale = new Date((instance?.createdAt.getTime() ?? 0) - 60_000);
    let ran = false;
    const r = await s.ifRunning(
      env(),
      { createdAt: stale, authority: WORKER_AUTHORITY },
      async () => {
        ran = true;
      },
    );
    expect(r).toEqual({ kind: "other_instance" });
    expect(ran).toBe(false);
  });

  it("on the running instance runs fn under a shared lease for supervision and refreshes last_used_at", async () => {
    const s = service();
    const h = await use(s);
    const instance = await s.currentInstance(env());
    const old = new Date(Date.now() - DAY);
    await db
      .updateTable("device_instances")
      .set({ last_used_at: old })
      .where("device_id", "=", env())
      .execute();
    const leases = sandboxLeasesFor({ redis, log: {} });
    calls = [];
    const r = await s.ifRunning(
      env(),
      { ...(instance as { createdAt: Date }), authority: WORKER_AUTHORITY },
      async (p, handle, sig) => {
        expect(handle).toEqual(h);
        // an exclusive lease (a suspension, a resume) cannot get in while fn runs
        expect(await leases.tryExclusive(env())).toBeNull();
        sig.throwIfAborted();
        expect(p.backgroundStatus).toBeTypeOf("function");
        return handle.id;
      },
    );
    expect(r).toEqual({ kind: "ran", value: h.id });
    expect(calls).toEqual([]);
    expect(execs).toEqual([]);
    expect((await row())?.last_used_at.getTime()).toBeGreaterThan(old.getTime());
    // the lease is released afterwards
    const ex = await leases.tryExclusive(env());
    expect(ex).not.toBeNull();
    await ex?.release();
  });
});

describe("ifRunning with a signal", () => {
  it("gives up waiting for the lease promptly when the signal aborts", async () => {
    const s = service();
    await use(s);
    const instance = (await s.currentInstance(env())) as { createdAt: Date };
    const leases = sandboxLeasesFor({ redis, log: {} });
    const held = await leases.tryExclusive(env());
    expect(held).not.toBeNull();
    try {
      const ac = new AbortController();
      let ran = false;
      const t0 = Date.now();
      const pending = s.ifRunning(
        env(),
        { ...instance, authority: WORKER_AUTHORITY },
        async () => {
          ran = true;
        },
        ac.signal,
      );
      setTimeout(() => ac.abort(new Error("shutting down")), 200);
      await expect(pending).rejects.toThrow("shutting down");
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(ran).toBe(false);
    } finally {
      await held?.release();
    }
  });
});
