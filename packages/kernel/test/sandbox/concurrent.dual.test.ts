import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type DeviceProvider,
  isSandboxOperationOutcomeUnknownError,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type KernelConfig, KernelConfigSchema } from "../../src/config/schema.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { SandboxLockLostError } from "../../src/sandbox/leases.js";
import type { SandboxService } from "../../src/sandbox/sandbox.service.js";
import {
  createFakeSandbox,
  fakeWorkspaceDir,
  readFakeSandboxOps,
} from "../fixtures/plugins/device-fake/index.js";
import { truncateTables } from "../helpers/db.js";
import { managedUse, sandboxServiceFor } from "../helpers/sandbox.js";

/**
 * Concurrent sandbox holders on two replicas (sub-agents spec §10.5, §10.9; environments spec
 * §4.2: several conversations share one device's instance). Each replica
 * is a `SandboxService` with its own PG pool and Redis connection, sharing PG, Redis and the fake
 * sandbox's provider root; the service keeps no state in process, so this equals two processes.
 * A replica "crashes" by losing its Redis connection while its command keeps running in the
 * sandbox (its provider ignores the abort, as a dead process would never send the kill).
 */

vi.setConfig({ testTimeout: 60_000 });

let pgc: TestContainer;
let rdc: TestContainer;
let root: string;
let config: KernelConfig;
const pools: ReturnType<typeof createDb>[] = [];
const clients: Redis[] = [];
const log = { info() {}, warn() {}, error() {} };

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis({ shared: true })]);
  await migrate(pgc.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
});

afterAll(async () => {
  for (const c of clients) c.disconnect();
  for (const p of pools) await p.destroy();
  await Promise.all([pgc?.stop(), rdc?.stop()]);
});

const replica = (impl: DeviceProvider, o: { ttlMs?: number } = {}) => {
  const pool = createDb(pgc.url, 4);
  const redis = new Redis(rdc.url);
  pools.push(pool);
  clients.push(redis);
  const s = sandboxServiceFor({
    db: kernelDb(pool),
    redis,
    providers: () => [{ plugin: "device-fake", version: "1.0.0", impl }],
    config: () => config,
    log,
    lockPollMs: 20,
    ...(o.ttlMs === undefined ? {} : { lockTtlMs: o.ttlMs }),
  });
  return { s, redis };
};

let orgId: string;
let conversationId: string;
/** A second conversation bound to the same device. */
let convB: string;
let accountId: string;
let envId: string;

beforeEach(async () => {
  const raw = createDb(pgc.url, 1);
  try {
    const r = new Redis(rdc.url);
    await r.flushdb();
    r.disconnect();
    await truncateTables(
      raw,
      "capybara.device_instances, capybara.devices, capybara.accounts, capybara.orgs",
    );
    accountId = randomUUID();
    orgId = randomUUID();
    const agentId = randomUUID();
    conversationId = randomUUID();
    await sql`INSERT INTO capybara.accounts (id, display_name) VALUES (${accountId}, 'U')`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.orgs (id, slug, name, created_by)
      VALUES (${orgId}, ${`o-${orgId.slice(0, 8)}`}, 'O', ${accountId})`.execute(raw);
    await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
      VALUES (${agentId}, ${orgId}, ${accountId}, 'org', 1)`.execute(raw);
    convB = randomUUID();
    for (const id of [conversationId, convB]) {
      await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id)
        VALUES (${id}, ${orgId}, ${agentId}, ${accountId})`.execute(raw);
    }
    envId = randomUUID();
    await sql`INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id, provider)
      VALUES (${envId}, ${orgId}, 'personal', ${accountId}, 'device-fake')`.execute(raw);
  } finally {
    await raw.destroy();
  }
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
  root = await mkdtemp(join(tmpdir(), "cap-sandbox-ccd-"));
  config = KernelConfigSchema.parse({
    db: { url: pgc.url },
    redis: { url: rdc.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
    sandbox: { maxConcurrentCommands: 4 },
  });
});

const ctx = (conv = conversationId) => ({
  orgId,
  deviceId: envId,
  holderConversationId: conv,
  actor: { accountId, conversationId: conv },
});
const signal = () => AbortSignal.timeout(50_000);
const run = (s: SandboxService, command: string, conv = conversationId) =>
  managedUse(
    s,
    ctx(conv),
    async (h, p, info, sig) => ({
      info,
      r: await p.exec(h, { command, timeoutMs: 40_000, maxOutputBytes: 1000, signal: sig }),
    }),
    signal(),
  );
const ops = async (op: string) => (await readFakeSandboxOps(root)).filter((o) => o[0] === op);
/** Waits until `cond` holds (the old polling loop's 20 s budget); an error surfaces. */
const until = (cond: () => Promise<boolean>, ms = 20_000) =>
  vi.waitFor(
    async () => {
      if (!(await cond())) throw new Error("condition not reached yet");
    },
    { timeout: ms },
  );

describe("concurrent sandbox holders (two replicas)", () => {
  it("two replicas racing on a fresh device create one instance and both enter it", async () => {
    const fake = createFakeSandbox(root);
    const a = replica(fake);
    const b = replica(fake);

    const [first, second] = await Promise.all([
      run(a.s, "echo first", conversationId),
      run(b.s, "echo second", convB),
    ]);

    expect(first.r.stdout).toBe("first\n");
    expect(second.r.stdout).toBe("second\n");
    expect(await ops("create")).toHaveLength(1);
  });

  it("a crashed holder in a shared device is taken over without any kill; a live sibling runs on", async () => {
    const fake = createFakeSandbox(root);
    const kill = vi.spyOn(fake, "kill");
    // Replica A dies before its command sees the abort.
    const never = () => new AbortController().signal;
    const completed: string[] = [];
    const deaf: DeviceProvider = {
      ...fake,
      async exec(handle, args) {
        const result = await fake.exec(handle, args, never());
        completed.push(result.stdout);
        return result;
      },
    };
    const a = replica(deaf, { ttlMs: 1500 });
    const b = replica(fake);
    await run(b.s, "true", convB);
    const holders = `capk:sandbox-holders:${envId}`;

    const id = (await ops("create"))[0]?.[1] as string;
    const workspace = fakeWorkspaceDir(root, id);
    // Both commands must still be live when B acquires its next lease.
    const command = (name: string) =>
      `: > ${name}.ready; until [ -e release ]; do sleep 0.05; done; echo ${name}-done`;
    const aCall = run(a.s, command("a"), conversationId).catch((e: unknown) => e);
    const bCall = run(b.s, command("b"), convB);
    try {
      await until(async () => {
        const files = await readdir(workspace);
        return files.includes("a.ready") && files.includes("b.ready");
      });
      expect(await b.redis.hlen(holders)).toBe(2);
      const users = `capk:sandbox-users:${envId}`;
      expect(await b.redis.zcard(users)).toBe(2);
      expect(await b.redis.keys("capk:sandbox-busy:*")).toEqual([]);

      // A crashes. Wait for its lease to expire by Redis time, without unregistering it.
      a.redis.disconnect();
      await until(async () => {
        const [seconds, micros] = await b.redis.time();
        const now = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
        return (await b.redis.zcount(users, `(${now}`, "+inf")) === 1;
      });
      const next = await run(b.s, "echo next", convB);
      expect(next.r.stdout).toBe("next\n");
      expect(await b.redis.hlen(holders)).toBe(1);
    } finally {
      await writeFile(join(workspace, "release"), "");
    }
    const bResult = await bCall;
    expect(bResult.r.exitCode).toBe(0);
    expect(bResult.r.stdout).toBe("b-done\n");
    // A's provider finished exactly once. The discarded holder cannot report a trusted result.
    const result = await aCall;
    expect(completed).toEqual(["a-done\n"]);
    expect(isSandboxOperationOutcomeUnknownError(result)).toBe(true);
    expect((result as Error).cause).toBeInstanceOf(SandboxLockLostError);
    expect(kill).not.toHaveBeenCalled();
  });

  it("suspendIdle skips while any holder is live and suspends after the last one ends", async () => {
    const fake = createFakeSandbox(root);
    const a = replica(fake);
    const b = replica(fake);
    await run(a.s, "true");
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    const gateB = new Promise<void>((r) => {
      releaseB = r;
    });
    let inside = 0;
    const hold = (s: SandboxService, gate: Promise<void>) =>
      managedUse(
        s,
        ctx(),
        async () => {
          inside++;
          await gate;
        },
        signal(),
      );
    const ha = hold(a.s, gateA);
    const hb = hold(b.s, gateB);
    await until(async () => inside === 2);
    const later = new Date(Date.now() + 11 * 60_000);
    expect(await a.s.suspendIdle(later)).toBe(0);
    releaseA();
    await ha;
    expect(await b.s.suspendIdle(later)).toBe(0);
    releaseB();
    await hb;
    expect(await a.s.suspendIdle(later)).toBe(1);
    expect(await ops("suspend")).toHaveLength(1);
  });
});
