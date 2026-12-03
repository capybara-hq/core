import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR, KERNEL_SCHEMA } from "../../src/kernel.js";
import { OrgQuota, orgRunLimit } from "../../src/runtime/quota.js";
import { settingsFor } from "../helpers/identity.js";
import { waitFor } from "../helpers/runs.js";

let pgc: TestContainer;
let rd: TestContainer;
let redis: Redis;
let raw: ReturnType<typeof createDb>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis({ shared: true })]);
  await migrate(pgc.url, { schema: KERNEL_SCHEMA, dir: KERNEL_MIGRATIONS_DIR });
  redis = new Redis(rd.url);
  raw = createDb(pgc.url, 3);
});
afterAll(async () => {
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});
beforeEach(async () => {
  await redis.flushdb();
  await sql`TRUNCATE capybara.deployment_settings`.execute(raw);
});

const config = KernelConfigSchema.parse({
  db: { url: "postgres://x" },
  redis: { url: "redis://x" },
  masterKey: Buffer.alloc(32, 7).toString("base64"),
  runtime: { orgConcurrency: 3 },
});

describe("OrgQuota", () => {
  it("admits another member while one member is saturated and fences expired holders", async () => {
    const replica = redis.duplicate();
    try {
      const q = new OrgQuota(redis);
      const quotas = [q, new OrgQuota(replica)];
      const alice = { accountId: "alice", limit: 1 };
      const bob = { accountId: "bob", limit: 1 };
      const orgKey = "capk:org-runs:o1";
      const memberKey = `capk:member-runs:{${orgKey}}:alice`;
      const winners = await Promise.all(
        quotas.map((quota, i) => quota.tryEnter("o1", `run/${i}`, 2, 60_000, alice)),
      );
      expect(winners.filter(Boolean)).toHaveLength(1);
      const old = `run/${winners.indexOf(true)}`;
      expect(await redis.zrange(orgKey, "0", "-1")).toEqual([old]);
      expect(await redis.zrange(memberKey, "0", "-1")).toEqual([old]);
      expect(await q.tryEnter("o1", "other/1", 2, 60_000, bob)).toBe(true);
      expect(await q.tryEnter("o1", "third/1", 2, 60_000, { accountId: "third", limit: 1 })).toBe(
        false,
      );
      await redis.multi().zadd(orgKey, "0", old).zadd(memberKey, "0", old).exec();
      expect(await q.tryEnter("o1", "run/new", 2, 60_000, alice)).toBe(true);
      expect(await q.renew("o1", old, 60_000, alice)).toBe(false);
      await q.leave("o1", old, alice);
      expect(await q.renew("o1", "run/new", 60_000, alice)).toBe(true);
      await redis.zrem(memberKey, "run/new");
      const score = await redis.zscore(orgKey, "run/new");
      expect(await q.renew("o1", "run/new", 60_000, alice)).toBe(false);
      expect(await redis.zscore(orgKey, "run/new")).toBe(score);
    } finally {
      replica.disconnect();
    }
  });

  it("limit 2：第 3 个 tryEnter 返回 false；leave 后可以进入；键带 TTL", async () => {
    const q = new OrgQuota(redis);
    expect(await q.tryEnter("o1", "r1", 2)).toBe(true);
    expect(await q.tryEnter("o1", "r2", 2)).toBe(true);
    expect(await q.tryEnter("o1", "r3", 2)).toBe(false);
    const ttl = await redis.pttl("capk:org-runs:o1");
    expect(ttl).toBeGreaterThan(60_000);
    expect(ttl).toBeLessThanOrEqual(120_000);
    // 同一 runId 重复进入不额外占名额
    expect(await q.tryEnter("o1", "r1", 2)).toBe(true);
    expect(await redis.zcard("capk:org-runs:o1")).toBe(2);
    await q.leave("o1", "r1");
    expect(await q.tryEnter("o1", "r3", 2)).toBe(true);
    // 其他组织不受影响
    expect(await q.tryEnter("o2", "r9", 2)).toBe(true);
  });

  it("不 leave、租约过期后可以进入（崩溃不泄漏）；renew 延长租约", async () => {
    const q = new OrgQuota(redis);
    expect(await q.tryEnter("o1", "r1", 1, 300)).toBe(true);
    expect(await q.tryEnter("o1", "r2", 1, 300)).toBe(false);
    // close to the 300 ms lease: renew must still find the member
    await sleep(200);
    expect(await q.renew("o1", "r1", 300)).toBe(true);
    // past the original expiry: only the renew above keeps the slot
    await sleep(200);
    expect(await q.tryEnter("o1", "r2", 1, 300)).toBe(false);
    // the renewed lease's TTL must elapse before the slot frees (the lease is 300 ms)
    await waitFor(async () => q.tryEnter("o1", "r2", 1, 300), 5_000, "the expired lease's slot");
    // r1 已被清理：renew 返回 false
    expect(await q.renew("o1", "r1", 300)).toBe(false);
  });

  it("runConcurrencyOverrides 对某个组织生效，其他组织用 runtime.orgConcurrency", async () => {
    const db = kernelDb(raw);
    await db
      .insertInto("deployment_settings")
      .values({ key: "runConcurrencyOverrides", value: JSON.stringify({ oA: 1 }) })
      .execute();
    const settings = settingsFor(db);
    const limitOf = (org: string) => orgRunLimit(settings, { get: () => config }, org);
    expect(await limitOf("oA")).toBe(1);
    expect(await limitOf("oB")).toBe(3);

    const q = new OrgQuota(redis);
    expect(await q.tryEnter("oA", "a1", await limitOf("oA"))).toBe(true);
    expect(await q.tryEnter("oA", "a2", await limitOf("oA"))).toBe(false);
    for (const r of ["b1", "b2", "b3"]) {
      expect(await q.tryEnter("oB", r, await limitOf("oB"))).toBe(true);
    }
    expect(await q.tryEnter("oB", "b4", await limitOf("oB"))).toBe(false);
  });

  it("runConcurrencyOverrides 值非法时整键回落默认值（逐键校验）", async () => {
    const db = kernelDb(raw);
    await db
      .insertInto("deployment_settings")
      .values({ key: "runConcurrencyOverrides", value: JSON.stringify({ oA: 0 }) })
      .execute();
    const settings = settingsFor(db);
    expect((await settings.get()).runConcurrencyOverrides).toEqual({});
    expect(await orgRunLimit(settings, { get: () => config }, "oA")).toBe(3);
  });
});
