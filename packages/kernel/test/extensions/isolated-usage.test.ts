import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareRlsTestDb, startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import {
  applyUsageBatch,
  ExtensionUsageCounters,
  ExtensionUsageFlusher,
  MAX_UNCONFIRMED_BATCHES,
  readExtensionUsage,
  readExtensionUsagePage,
  type UsageCounter,
} from "../../src/extensions/isolated/usage.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

/**
 * `extension_usage` (migration 0238, plan task 1.2c): additive flushes from several replicas into
 * the same hourly bucket, idempotent retried batches, the read seam and the org RLS policy.
 */

let pgc: TestContainer;
let raw: ReturnType<typeof createDb>;
const HOUR = "2026-12-05T09:00:00.000Z";
const at = () => Date.parse("2026-12-05T09:30:00.000Z");

beforeAll(async () => {
  pgc = await startTestPostgres();
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(pgc.url, 8);
  await sql`INSERT INTO capybara.orgs (id, slug, name)
    VALUES ('org-a', 'a', 'A'), ('org-b', 'b', 'B')`.execute(raw);
});
afterAll(async () => {
  await raw?.destroy();
  await pgc?.stop();
});

const amount = async (orgId: string, counter: string) =>
  Number(
    (
      await sql<{ amount: string }>`SELECT amount::text AS amount FROM capybara.extension_usage
        WHERE org_id = ${orgId} AND plugin = 'fixture' AND counter = ${counter}`.execute(raw)
    ).rows[0]?.amount ?? 0,
  );

describe("extension_usage", () => {
  it("fresh: the erasure fingerprint matches the reviewed schema", async () => {
    expect(await orgCatalogDrift(kernelDb(raw))).toBeUndefined();
  });

  it("sums concurrent flushes of several replicas into one bucket exactly", async () => {
    const replicas = Array.from({ length: 4 }, () => {
      const counters = new ExtensionUsageCounters(at);
      return { counters, flusher: new ExtensionUsageFlusher({ db: raw, counters }) };
    });
    let expected = 0;
    for (let round = 0; round < 5; round++) {
      replicas.forEach(({ counters }, i) => {
        counters.add("org-a", "fixture", "invocations", i + 1);
        expected += i + 1;
      });
      // Every replica writes the same (org, plugin, hour, counter) row at once.
      await Promise.all(replicas.map(({ flusher }) => flusher.flush()));
    }
    expect(await amount("org-a", "invocations")).toBe(expected);
  });

  it("adds shared keys counted in opposite orders by concurrent replicas without a deadlock", async () => {
    const keys: [string, UsageCounter][] = [
      ["org-a", "broker.kv"],
      ["org-a", "broker.net"],
      ["org-a", "stream_frames"],
      ["org-b", "broker.kv"],
      ["org-b", "broker.net"],
      ["org-b", "stream_frames"],
    ];
    const replicas = Array.from({ length: 4 }, (_, i) => {
      const counters = new ExtensionUsageCounters(at);
      return {
        counters,
        flusher: new ExtensionUsageFlusher({ db: raw, counters }),
        reverse: i % 2,
      };
    });
    for (let round = 0; round < 8; round++) {
      for (const { counters, reverse } of replicas) {
        // Each replica counts the same keys, half of them in the opposite order.
        for (const [orgId, counter] of reverse ? [...keys].reverse() : keys) {
          counters.add(orgId, "shared", counter, 1);
        }
      }
      await Promise.all(replicas.map(({ flusher }) => flusher.flush()));
    }
    const rows = await sql<{ org_id: string; counter: string; amount: string }>`
      SELECT org_id, counter, amount::text AS amount FROM capybara.extension_usage
      WHERE plugin = 'shared' ORDER BY org_id, counter`.execute(raw);
    expect(rows.rows).toHaveLength(keys.length);
    expect(rows.rows.every((row) => row.amount === String(8 * replicas.length))).toBe(true);
  });

  it("issues no statement when there is nothing to flush", async () => {
    let statements = 0;
    const db = new Proxy(raw, {
      get(target, key, receiver) {
        if (key === "getExecutor") {
          statements++;
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const flusher = new ExtensionUsageFlusher({ db, counters: new ExtensionUsageCounters(at) });
    await flusher.flush();
    await flusher.stop();
    expect(statements).toBe(0);
  });

  it("flushes the pending increments and stops its timer on a graceful stop", async () => {
    const counters = new ExtensionUsageCounters(at);
    const flusher = new ExtensionUsageFlusher({ db: raw, counters, intervalMs: 3_600_000 });
    flusher.start();
    counters.add("org-b", "stopping", "invocations", 4);
    await flusher.stop();
    const rows = await sql<{ amount: string }>`SELECT amount::text AS amount
      FROM capybara.extension_usage WHERE plugin = 'stopping'`.execute(raw);
    expect(rows.rows).toEqual([{ amount: "4" }]);
    // Stopped: later increments wait for an explicit flush, no timer fires.
    counters.add("org-b", "stopping", "invocations", 1);
    expect(flusher.pendingBatches).toBe(0);
  });

  it("caps the batches kept through a PostgreSQL outage, dropping the oldest with a warning", async () => {
    const down = createDb("postgres://u:p@127.0.0.1:1/none", 1);
    const counters = new ExtensionUsageCounters(at);
    const dropped: number[] = [];
    const flusher = new ExtensionUsageFlusher({
      db: down,
      counters,
      onError: () => {},
      onDropped: ({ rows }) => dropped.push(rows),
    });
    try {
      for (let i = 0; i < MAX_UNCONFIRMED_BATCHES + 5; i++) {
        counters.add("org-a", "outage", "invocations", 1);
        await flusher.flush();
      }
      expect(flusher.pendingBatches).toBe(MAX_UNCONFIRMED_BATCHES);
      expect(dropped).toEqual([1, 1, 1, 1, 1]);
    } finally {
      await down.destroy();
    }
  });

  it("counts a retried batch once and skips rows of a deleted org", async () => {
    const rows = [
      {
        orgId: "org-b",
        plugin: "fixture",
        hour: HOUR,
        counter: "net_bytes_out" as const,
        amount: 7,
      },
      {
        orgId: "gone",
        plugin: "fixture",
        hour: HOUR,
        counter: "net_bytes_out" as const,
        amount: 9,
      },
    ];
    expect(await applyUsageBatch(raw, "batch-1", rows)).toBe(true);
    // The first attempt committed but its caller saw an error: the retry adds nothing.
    expect(await applyUsageBatch(raw, "batch-1", rows)).toBe(false);
    expect(await amount("org-b", "net_bytes_out")).toBe(7);
    expect(await amount("gone", "net_bytes_out")).toBe(0);
  });

  it("keeps an unconfirmed batch with its id and applies it on the next flush", async () => {
    const counters = new ExtensionUsageCounters(at);
    const errors: unknown[] = [];
    let fail = true;
    // A pool nothing listens on stands in for a lost connection.
    const down = createDb("postgres://u:p@127.0.0.1:1/none", 1);
    const db = new Proxy(raw, {
      get(target, key, receiver) {
        if (key === "getExecutor") {
          return () => (fail ? down : target).getExecutor();
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const flusher = new ExtensionUsageFlusher({ db, counters, onError: (e) => errors.push(e) });
    counters.add("org-b", "fixture", "broker.kv", 3);
    await flusher.flush();
    expect(errors).toHaveLength(1);
    expect(await amount("org-b", "broker.kv")).toBe(0);
    fail = false;
    counters.add("org-b", "fixture", "broker.kv", 2);
    await flusher.flush();
    expect(await amount("org-b", "broker.kv")).toBe(5);
    await down.destroy();
  });

  it("reads usage rows per org, plugin and hour through the read seam", async () => {
    await applyUsageBatch(raw, "batch-read", [
      { orgId: "org-a", plugin: "fixture", hour: HOUR, counter: "busy_lane_ms", amount: 2_500 },
      { orgId: "org-a", plugin: "fixture", hour: HOUR, counter: "broker.net", amount: 4 },
      { orgId: "org-a", plugin: "fixture", hour: HOUR, counter: "stream_frames", amount: 6 },
    ]);
    const rows = await withOrgScope("org-a", () =>
      readExtensionUsage(kernelDb(raw), {
        from: new Date(HOUR),
        to: new Date(Date.parse(HOUR) + 3_600_000),
        orgId: "org-a",
        plugin: "fixture",
      }),
    );
    expect(rows).toEqual([
      expect.objectContaining({
        orgId: "org-a",
        plugin: "fixture",
        hour: new Date(HOUR),
        busyLaneSeconds: 2.5,
        streamFrames: 6,
        brokerCallbacks: { net: 4 },
      }),
    ]);
    const deployment = await asPlatform("test: every org's usage", () =>
      readExtensionUsage(kernelDb(raw), {
        from: new Date(HOUR),
        to: new Date(Date.parse(HOUR) + 3_600_000),
      }),
    );
    expect([...new Set(deployment.map((row) => row.orgId))].sort()).toEqual(["org-a", "org-b"]);
  });

  it("pages complete hourly groups for just one org, including sparse and empty pages", async () => {
    const from = new Date("2026-12-01T00:00:00Z");
    const to = new Date("2026-12-02T00:00:00Z");
    const hour = "2026-12-01T23:00:00Z";
    const base = { orgId: "org-a", plugin: "alpha", hour };
    await applyUsageBatch(raw, "page", [
      { ...base, counter: "busy_lane_ms", amount: 2_500 },
      { ...base, counter: "broker.net", amount: 3 },
      { ...base, counter: "broker.constructor", amount: 4 },
      { ...base, counter: "stream_frames", amount: 7 },
      { ...base, counter: "invocations", amount: 8 },
      { ...base, plugin: "beta", counter: "net_bytes_in", amount: 12 },
      { ...base, plugin: "beta", counter: "net_bytes_out", amount: 15 },
      { ...base, hour: from.toISOString(), counter: "busy_lane_ms", amount: 3_601_000 },
      { ...base, hour: to.toISOString(), counter: "invocations", amount: 99 },
      { ...base, hour: "2026-11-30T23:00:00Z", counter: "invocations", amount: 99 },
      { ...base, orgId: "org-b", counter: "invocations", amount: 99 },
      { ...base, orgId: "org-b", plugin: "other", counter: "invocations", amount: 99 },
    ]);
    const read = (page: number) =>
      withOrgScope("org-a", () =>
        readExtensionUsagePage(kernelDb(raw), { orgId: "org-a", from, to, page, size: 1 }),
      );
    expect(await read(1)).toEqual({
      total: 3,
      items: [
        {
          ...base,
          hour: new Date(hour),
          invocations: 8,
          streamFrames: 7,
          busyLaneSeconds: 2.5,
          netBytesIn: 0,
          netBytesOut: 0,
          brokerCallbacks: { net: 3, constructor: 4 },
        },
      ],
    });
    expect(await read(2)).toMatchObject({
      total: 3,
      items: [
        {
          plugin: "beta",
          netBytesIn: 12,
          netBytesOut: 15,
          invocations: 0,
          brokerCallbacks: {},
        },
      ],
    });
    expect(await read(3)).toMatchObject({
      total: 3,
      items: [{ hour: from, busyLaneSeconds: 3601 }],
    });
    expect(await read(4)).toEqual({ total: 3, items: [] });
  });

  it("rejects a bigint that cannot be represented as a safe counter", async () => {
    const from = new Date("2026-12-03T00:00:00Z");
    const to = new Date("2026-12-04T00:00:00Z");
    await sql`INSERT INTO capybara.extension_usage (org_id,plugin,hour,counter,amount)
      VALUES ('org-a','unsafe',${from},'net_bytes_in',9007199254740993)`.execute(raw);
    await expect(
      withOrgScope("org-a", () =>
        readExtensionUsagePage(kernelDb(raw), { orgId: "org-a", from, to, page: 1, size: 20 }),
      ),
    ).rejects.toThrow(/safe integer/);
  });

  it("enforce: an org sees only its own usage rows", async () => {
    const config = await prepareRlsTestDb(
      KernelConfigSchema.shape.db.parse({ url: pgc.url, rls: "enforce" }),
    );
    const runtime = createDb(config.url, 1);
    try {
      const seen = await runtime.transaction().execute(async (tx) => {
        await sql`SELECT set_config('capybara.rls', 'enforce', true),
          set_config('capybara.scope', 'org', true),
          set_config('capybara.org_id', 'org-b', true)`.execute(tx);
        return (
          await sql<{
            org_id: string;
          }>`SELECT DISTINCT org_id FROM capybara.extension_usage`.execute(tx)
        ).rows;
      });
      expect(seen).toEqual([{ org_id: "org-b" }]);
    } finally {
      await runtime.destroy();
    }
  });

  it("inherited: a database from before 0238 gains the tables with RLS on", async () => {
    const pg = await startTestPostgres();
    const db = createDb(pg.url, 2);
    const dir = await mkdtemp(join(tmpdir(), "cap-usage-"));
    try {
      for (const file of await readdir(KERNEL_MIGRATIONS_DIR)) {
        if (/^\d{4}_.*\.sql$/.test(file) && file < "0238_") {
          await cp(join(KERNEL_MIGRATIONS_DIR, file), join(dir, file));
        }
      }
      await migrate(pg.url, { schema: "capybara", dir });
      await sql`INSERT INTO capybara.orgs (id, slug, name) VALUES ('old', 'old', 'Old')`.execute(
        db,
      );
      const applied = await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
      expect(applied.applied).toContain("0238_extension_usage.sql");
      const flags = await sql<{ enabled: boolean; forced: boolean }>`
        SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class
        WHERE oid = 'capybara.extension_usage'::regclass`.execute(db);
      expect(flags.rows).toEqual([{ enabled: true, forced: true }]);
      expect(
        await applyUsageBatch(db, "inherited", [
          { orgId: "old", plugin: "p", hour: HOUR, counter: "invocations", amount: 1 },
        ]),
      ).toBe(true);
    } finally {
      await db.destroy();
      await pg.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
