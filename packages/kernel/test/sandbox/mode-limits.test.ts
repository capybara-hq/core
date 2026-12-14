import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type DeviceProvider, StaleFenceError } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import type { ApiError } from "../../src/errors.js";
import { SandboxLockLostError } from "../../src/sandbox/leases.js";
import type { SandboxService } from "../../src/sandbox/sandbox.service.js";
import {
  mapSandboxError,
  SANDBOX_CREATE_FAILED_TEXT,
} from "../../src/tools/builtins/sandbox/common.js";
import {
  createFakeSandbox,
  FAKE_REFUSAL_SECRET,
  type FakeSandboxOptions,
  fakeSandboxState,
  readFakeSandboxLimits,
  readFakeSandboxOps,
  setFakeSandboxRefuseOpenEgress,
} from "../fixtures/plugins/device-fake/index.js";
import { truncateTables } from "../helpers/db.js";
import {
  managedUse,
  type SandboxServiceDeps,
  sandboxServiceFor,
  seedDevice,
} from "../helpers/sandbox.js";

/** Publication and recovery of per-operation network rules on cloud devices. */
let pgc: TestContainer;
let rdc: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let config: ReturnType<typeof KernelConfigSchema.parse>;
let root: string;
let provider: DeviceProvider;
const warned: string[] = [];
const log = { info() {}, warn: (m: string) => void warned.push(m), error() {} };
const signal = () => AbortSignal.timeout(30_000);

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
let accountId: string;
let deviceId: string;

async function newOrg(): Promise<{ orgId: string; accountId: string }> {
  const owner = randomUUID();
  const id = randomUUID();
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES (${owner}, 'U')`.execute(raw);
  await sql`INSERT INTO capybara.orgs (id, slug, name, created_by)
    VALUES (${id}, ${`o-${id.slice(0, 8)}`}, 'O', ${owner})`.execute(raw);
  await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
    VALUES (${randomUUID()}, ${id}, ${owner}, 'org', 1)`.execute(raw);
  return { orgId: id, accountId: owner };
}

/** A provider over the shared root with the given limits behaviour. */
const fake = (o: FakeSandboxOptions = {}) => createFakeSandbox(root, o);

beforeEach(async () => {
  warned.length = 0;
  await redis.flushdb();
  await truncateTables(
    raw,
    "capybara.device_instances, capybara.devices, capybara.accounts, capybara.orgs, capybara.automations, capybara.automation_runs",
  );
  if (root) await rm(root, { recursive: true, force: true });
  root = await mkdtemp(join(tmpdir(), "cap-sandbox-modes-"));
  provider = fake();
  config = KernelConfigSchema.parse({
    db: { url: pgc.url },
    redis: { url: rdc.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
  });
  ({ orgId, accountId } = await newOrg());
  deviceId = await seedDevice(raw, orgId);
});

const service = (
  p: () => DeviceProvider = () => provider,
  lockTtlMs?: number,
  extra: Partial<SandboxServiceDeps> = {},
) =>
  sandboxServiceFor({
    db,
    redis,
    providers: () => [{ plugin: "device-fake", version: "1.0.0", impl: p() }],
    config: () => config,
    log,
    lockPollMs: 20,
    ...(lockTtlMs !== undefined && { lockTtlMs }),
    ...extra,
  });

/**
 * The org's mode switch. `off` also selects the allowlist network (the org's `deviceNetwork`),
 * because a cloud device in sandbox mode applies it; `allowed` is auto mode, which ignores it.
 */
const setAutoMode = (mode: "allowed" | "off") =>
  sql`UPDATE capybara.orgs SET settings = ${JSON.stringify({
    outsideSandbox: mode,
    deviceNetwork: mode === "off" ? { ceiling: "allowlist" } : { default: "open" },
  })}::jsonb
    WHERE id = ${orgId}`.execute(raw);
const setOrgSettings = (value: unknown) =>
  sql`UPDATE capybara.orgs SET settings = ${JSON.stringify(value)}::jsonb
    WHERE id = ${orgId}`.execute(raw);
const record = async (id = deviceId) =>
  (
    await db
      .selectFrom("device_instances")
      .select("instance_limits")
      .where("device_id", "=", id)
      .executeTakeFirst()
  )?.instance_limits as Record<string, unknown> | null | undefined;
const modeOf = async (id = deviceId) => (await record(id))?.mode;
const networkKindOf = async (id = deviceId) =>
  ((await record(id))?.network as { kind?: string } | undefined)?.kind;

/** One use of the device on the managed route (as a tool call does); `sig` defaults to 30 s. */
const use = (s: SandboxService, runId?: string, id = deviceId, sig: AbortSignal = signal()) =>
  managedUse(
    s,
    {
      orgId,
      deviceId: id,
      holderConversationId: randomUUID(),
      actor: { accountId, conversationId: randomUUID(), ...(runId !== undefined && { runId }) },
    },
    async (h, _p, info) => ({ h, info }),
    sig,
  );

const status = async (id = deviceId) =>
  (
    await db
      .selectFrom("device_instances")
      .select("status")
      .where("device_id", "=", id)
      .executeTakeFirst()
  )?.status;

const ops = async (op: string) => (await readFakeSandboxOps(root)).filter((o) => o[0] === op);

describe("creation records the effective mode and network", () => {
  it("a device follows the org: auto mode with the open public network, sandbox with the allowlist", async () => {
    const s = service();
    await use(s);
    expect((await readFakeSandboxLimits(root)).at(-1)?.rules?.publicNetwork).toBe("open");
    expect(await modeOf()).toBe("auto");
    expect(await networkKindOf()).toBe("open-public");

    const other = await seedDevice(raw, orgId);
    await setAutoMode("off");
    await use(s, undefined, other);
    expect((await readFakeSandboxLimits(root)).at(-1)?.rules?.publicNetwork).toMatchObject({
      allowlist: expect.any(Array),
    });
    expect(await modeOf(other)).toBe("sandbox");
    expect(await networkKindOf(other)).toBe("allowlist");
  });
});

describe("a changed mode on use", () => {
  it("resume carries current rules before the instance becomes usable", async () => {
    const base = fake();
    let network: unknown;
    provider = {
      ...base,
      async resume(h, args, sig) {
        network = args.rules.publicNetwork;
        return base.resume(h, args, sig);
      },
    };
    const s = service();
    const first = await use(s);
    expect(await s.suspendIdle(new Date(Date.now() + 86400000))).toBe(1);
    await setAutoMode("off");
    const again = await use(s);
    expect(again.h.id).toBe(first.h.id);
    expect(network).toMatchObject({ allowlist: expect.any(Array) });
    expect(await ops("resume")).toHaveLength(1);
    expect(await ops("stat")).toHaveLength(0);
    expect(await modeOf()).toBe("sandbox");
  });

  it.each(["org", "platform"] as const)(
    "the %s outside-sandbox setting alone never changes a cloud instance's applied limits",
    async (layer) => {
      // a cloud device has no outside of its sandbox: toggling the setting is no provider update
      // (Docker would drop its egress proxy) and no pending change
      provider = fake();
      const s = service();
      const first = await use(s);
      const before = await record();
      if (layer === "org") await setOrgSettings({ outsideSandbox: "off" });
      else
        config = KernelConfigSchema.parse({
          ...config,
          devices: { ...config.devices, outsideSandbox: "off" },
        });
      expect(await s.limitsState({ orgId, deviceId })).toMatchObject({
        pendingNextUse: false,
        pendingFilesReset: false,
      });
      const again = await use(s);
      expect(again.h.id).toBe(first.h.id);
      expect(again.info).toMatchObject({ fresh: false, restarted: false });
      expect(await ops("stat")).toEqual([]);
      expect(await ops("create")).toHaveLength(1);
      expect(await record()).toEqual(before);
    },
  );

  it("a NULL record (an instance made before auto mode) differs once", async () => {
    const s = service();
    await use(s);
    await sql`UPDATE capybara.device_instances SET instance_limits = NULL
      WHERE device_id = ${deviceId}`.execute(raw);
    const again = await use(s);
    expect(again.info).toMatchObject({ restarted: false });
    expect(await modeOf()).toBe("auto");
    await use(s);
    expect(await ops("create")).toHaveLength(1);
    expect(await ops("stat")).toHaveLength(1);
  });

  // device-provider spec §6.3: a host added to a list reaches the existing instance at its next
  // use, once (the record then covers it); resources alone still wait for a new instance
  it("a widened host list reaches the running instance once at its next use; cpu or memory alone never", async () => {
    provider = fake();
    const s = service();
    await setAutoMode("off");
    const first = await use(s);
    await setOrgSettings({
      outsideSandbox: "off",
      deviceNetwork: { ceiling: "allowlist", extraHosts: ["example.com"] },
    });
    expect(await s.limitsState({ orgId, deviceId })).toMatchObject({
      pendingNextUse: true,
      pendingFilesReset: false,
    });
    const again = await use(s);
    expect(again.h.id).toBe(first.h.id);
    expect(await ops("stat")).toEqual([["stat", first.h.id]]);
    const network = (await record())?.network as { hosts?: string[] } | undefined;
    expect(network?.hosts).toContain("example.com");
    expect((await s.limitsState({ orgId, deviceId })).pendingNextUse).toBe(false);
    // applied once: no loop
    await use(s);
    expect(await ops("stat")).toHaveLength(1);
    await sql`INSERT INTO capybara.deployment_settings (key, value)
      VALUES ('sandboxLimitOverrides', ${JSON.stringify({ [orgId]: { cpu: 4 } })}::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`.execute(raw);
    await use(s);
    expect(await ops("stat")).toHaveLength(1);
    expect(await ops("create")).toHaveLength(1);
    await sql`DELETE FROM capybara.deployment_settings WHERE key = 'sandboxLimitOverrides'`.execute(
      raw,
    );
  });

  it("a host-only narrowing reaches the running instance on its next use (spec §124)", async () => {
    provider = fake();
    const s = service();
    await setAutoMode("off");
    const first = await use(s);
    await setOrgSettings({
      outsideSandbox: "off",
      deviceNetwork: { ceiling: "allowlist", excludedHosts: ["pypi.org"] },
    });
    // the device page says so before the use applies it
    expect(await s.limitsState({ orgId, deviceId })).toMatchObject({
      pendingNextUse: true,
      pendingFilesReset: false,
    });
    const again = await use(s);
    expect(again.h.id).toBe(first.h.id);
    expect(await ops("stat")).toHaveLength(1);
    expect((await s.limitsState({ orgId, deviceId })).pendingNextUse).toBe(false);
    const network = (await record())?.network as { hosts?: string[] } | undefined;
    expect(network?.hosts).toContain("github.com");
    expect(network?.hosts).not.toContain("pypi.org");
  });
});

describe("network fence and pending publication", () => {
  const hostsOf = (rec: Record<string, unknown> | null | undefined) =>
    (rec?.network as { hosts?: string[] } | undefined)?.hosts ?? [];
  /** The row as another connection sees it now (only committed writes). */
  const committed = async () =>
    (
      await sql<{ generation: number; instance_limits: Record<string, unknown> | null }>`
        SELECT generation, instance_limits FROM capybara.device_instances
        WHERE device_id = ${deviceId}`.execute(raw)
    ).rows[0];

  it("commits pending rules before dispatch and publishes the new token only after success", async () => {
    const base = fake();
    let seen: Awaited<ReturnType<typeof committed>> | undefined;
    let token: number | undefined;
    let network: unknown;
    provider = {
      ...base,
      async stat(h, args, sig) {
        seen = await committed();
        token = h.networkFence?.token;
        network = args.rules.publicNetwork;
        return base.stat(h, args, sig);
      },
    };
    const s = service();
    const first = await use(s);
    await setAutoMode("off");
    const again = await use(s);
    expect(again.h.id).toBe(first.h.id);
    expect(again.info).toMatchObject({ fresh: false, restarted: false });
    expect(seen?.generation).toBe(token);
    expect(seen?.instance_limits).toMatchObject({
      networkGeneration: first.h.networkFence?.token,
      network: { kind: "open-public" },
      pending: { network: { kind: "allowlist" } },
    });
    expect(network).toEqual({ allowlist: expect.arrayContaining(["github.com"]) });
    expect(again.h.networkFence?.token).toBeGreaterThan(token ?? 0);
    expect((await record())?.networkGeneration).toBe(again.h.networkFence?.token);
    expect((await record())?.pending).toBeUndefined();
    expect(await ops("create")).toHaveLength(1);
  });

  it("a stale widening leaves the original publication intact and the target pending", async () => {
    const base = fake();
    provider = Object.assign(Object.create(base) as DeviceProvider, {
      stat: async () => {
        throw new StaleFenceError("a newer holder applied a higher token", { current: 99 });
      },
    });
    const s = service();
    await setAutoMode("off");
    const first = await use(s);
    await setOrgSettings({
      outsideSandbox: "off",
      deviceNetwork: { ceiling: "allowlist", extraHosts: ["example.com"] },
    });
    await expect(use(s)).rejects.toBeInstanceOf(StaleFenceError);
    expect(await ops("create")).toHaveLength(1);
    expect(await ops("destroy")).toHaveLength(0);
    // a stale holder touches nothing more (no quarantine of what a newer holder may use)
    expect(await ops("suspend")).toHaveLength(0);
    expect(await status()).toBe("running");
    expect(await fakeSandboxState(root, first.h.id)).toBe("running");
    // never recorded as applied; the intent stays for the next holder
    const rec = await record();
    expect(hostsOf(rec)).not.toContain("example.com");
    expect(rec?.pending).toBeDefined();
  });

  it("a StaleFenceError from create while the record still holds heals: the generation passes the provider's token", async () => {
    const base = fake();
    let refuse = true;
    const tokens: number[] = [];
    provider = Object.assign(Object.create(base) as DeviceProvider, {
      create: async (a: Parameters<DeviceProvider["create"]>[0]) => {
        tokens.push(a.fence.token);
        if (refuse) {
          refuse = false;
          throw new StaleFenceError("the instance holds a newer token", { current: 1000 });
        }
        return base.create(a);
      },
    });
    const s = service();
    // this holder still holds the record: the provider is ahead of it (a restored database)
    await expect(use(s)).rejects.toBeInstanceOf(SandboxLockLostError);
    expect((await committed())?.generation).toBeGreaterThan(1000);
    expect(warned).toContain(
      "a device provider holds a fence token ahead of the device record; generation raised so the next use applies again",
    );
    await use(s);
    expect(tokens[1]).toBeGreaterThan(1000);
  });

  it("a recorded intent whose applied limits match the desired ones is applied again at the next use", async () => {
    provider = fake();
    const s = service();
    await setAutoMode("off");
    const first = await use(s);
    const rec = await record();
    // A holder sent a wider list and never received a reply.
    await sql`UPDATE capybara.device_instances
      SET instance_limits = ${JSON.stringify({
        ...rec,
        pending: { ...rec, network: { kind: "allowlist", hosts: ["wide.example"] } },
      })}::jsonb WHERE device_id = ${deviceId}`.execute(raw);
    expect((await s.limitsState({ orgId, deviceId })).pendingNextUse).toBe(true);
    const again = await use(s);
    expect(again.h.id).toBe(first.h.id);
    expect(await ops("stat")).toHaveLength(1);
    expect(hostsOf(await record())).not.toContain("wide.example");
    expect((await record())?.pending).toBeUndefined();
    expect((await s.limitsState({ orgId, deviceId })).pendingNextUse).toBe(false);
  });
});

describe("failed network publications", () => {
  it("quarantines a failed narrowing and resumes with fresh rules", async () => {
    const base = fake();
    provider = {
      ...base,
      async stat() {
        throw new Error("publication failed");
      },
    };
    const s = service();
    const first = await use(s);
    await setAutoMode("off");
    await expect(use(s)).rejects.toThrow("publication failed");
    expect(await status()).toBe("suspended");
    expect(await fakeSandboxState(root, first.h.id)).toBe("suspended");
    expect((await record())?.pending).toMatchObject({ network: { kind: "allowlist" } });
    expect((await use(s)).h.id).toBe(first.h.id);
    expect((await record())?.pending).toBeUndefined();
    expect(await networkKindOf()).toBe("allowlist");
  });

  it("destroys a running instance on kept files if quarantine cannot suspend it", async () => {
    const base = fake();
    provider = {
      ...base,
      async stat() {
        throw new Error("publication failed");
      },
      async suspend() {
        throw new Error("suspend failed");
      },
    };
    const s = service();
    const first = await use(s);
    await setAutoMode("off");
    await expect(use(s)).rejects.toThrow("publication failed");
    expect(await status()).toBe("destroyed");
    expect((await use(s)).h.id).not.toBe(first.h.id);
    expect(await ops("create-fs")).toHaveLength(1);
    expect(await ops("create")).toHaveLength(2);
  });

  it("refuses unsupported allowlists and suspends the open instance", async () => {
    provider = fake({ egressAllowlist: false });
    const s = service();
    await use(s);
    await setAutoMode("off");
    await expect(use(s)).rejects.toMatchObject({ code: "device.provider_no_allowlist" });
    expect(await status()).toBe("suspended");
    expect((await record())?.pending).toBeDefined();
    expect(await ops("stat")).toHaveLength(0);
  });

  it("defers widening on a narrowing-only probe and publishes it on the next full refresh", async () => {
    const s = service();
    const device = { orgId, deviceId };
    await setAutoMode("off");
    await use(s);
    await setAutoMode("allowed");
    expect(await s.applyLimitsIfRunning(device, signal(), true)).toBe("unchanged");
    expect(await networkKindOf()).toBe("allowlist");
    expect(await s.applyLimitsIfRunning(device, signal())).toBe("applied");
    expect(await networkKindOf()).toBe("open-public");
    expect(await s.applyLimitsIfRunning(device, signal())).toBe("unchanged");
    expect(await ops("stat")).toHaveLength(1);
  });

  it("redacts an open network refusal and can still create with an allowlist", async () => {
    await setFakeSandboxRefuseOpenEgress(root, true);
    const s = service();
    await expect(use(s)).rejects.toMatchObject({
      code: "sandbox.open_network_refused",
      message: expect.not.stringContaining(FAKE_REFUSAL_SECRET),
    });
    await setAutoMode("off");
    await use(s);
    expect(await networkKindOf()).toBe("allowlist");
  });

  it("any other create failure becomes sandbox.create_failed without the provider's message", async () => {
    await setAutoMode("off");
    const failing = fake();
    const p: DeviceProvider = Object.create(failing);
    p.create = async () => {
      throw new Error(`no image configured (${FAKE_REFUSAL_SECRET})`);
    };
    const err = await use(service(() => p)).catch((e: unknown) => e);
    expect((err as ApiError).code).toBe("sandbox.create_failed");
    expect((err as Error).message).not.toContain(FAKE_REFUSAL_SECRET);
    expect((mapSandboxError(err, undefined) as Error).message).toBe(SANDBOX_CREATE_FAILED_TEXT);
    expect(warned).toContain("the sandbox provider failed to create a device's sandbox");
  });
});

describe("file reset", () => {
  it("a file reset clears the record of an instance provider; the next create records again", async () => {
    const s = service();
    await use(s);
    expect(await modeOf()).toBe("auto");
    await s.resetFileSystem(deviceId);
    expect(await record()).toBeNull();
    await setAutoMode("off");
    await use(s);
    expect(await modeOf()).toBe("sandbox");
  });
});

describe("scheduled runs use the effective mode like any use", () => {
  it("an unattended run needs no mode grant: it uses the effective mode and records no missing grant", async () => {
    const s = service();
    await setAutoMode("off");
    const taskId = randomUUID();
    const taskRunId = randomUUID();
    const runId = randomUUID();
    const conversationId = randomUUID();
    await sql`INSERT INTO capybara.automations (id, org_id, account_id, agent_id, name, prompt,
        trigger, mode, device_id)
      VALUES (${taskId}, ${orgId}, ${accountId}, 'agent', 'T', 'p',
        ${JSON.stringify({ kind: "cron", expr: "0 9 * * *", timeZone: "UTC" })}::jsonb, 'new',
        ${deviceId})`.execute(raw);
    await sql`INSERT INTO capybara.automation_runs (id, automation_id, org_id, scheduled_for,
        trigger_key, trial, status)
      VALUES (${taskRunId}, ${taskId}, ${orgId}, now(), ${taskRunId}, false, 'running')`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id)
      SELECT ${conversationId}, ${orgId}, a.id, ${accountId}
      FROM capybara.agents a WHERE a.org_id = ${orgId} LIMIT 1`.execute(raw);
    await sql`INSERT INTO capybara.runs (id, conversation_id, status, agent_version,
        trigger_account_id, trigger_seq, automation_run_id)
      VALUES (${runId}, ${conversationId}, 'running', 1, ${accountId}, 0, ${taskRunId})`.execute(
      raw,
    );
    await use(s, runId);
    expect(await modeOf()).toBe("sandbox");
    const row = await db
      .selectFrom("automation_runs")
      .select("missing_grants")
      .where("id", "=", taskRunId)
      .executeTakeFirstOrThrow();
    expect(row.missing_grants).toEqual([]);
  });
});
