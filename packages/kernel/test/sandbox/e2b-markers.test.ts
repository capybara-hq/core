import { randomUUID } from "node:crypto";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { E2bMarkerLock, E2bMarkerSet, E2bMarkers } from "../../src/sandbox/e2b-markers.js";
import { type DatabaseHandles, databaseHandles } from "../helpers/database.js";

const A = Buffer.alloc(32, 1).toString("base64");
const B = Buffer.alloc(32, 2).toString("base64");

let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  pool: ReturnType<typeof createDb>,
  h: DatabaseHandles;
function markers(secret: string | undefined, lock?: E2bMarkerLock) {
  const config = { get: () => ({ devices: { e2b: { markerSecret: secret } } }) };
  return new E2bMarkers(
    config as unknown as KernelConfigService,
    h.db,
    h.txHost,
    lock ?? new E2bMarkerLock(h.xactLock, h.txHost),
  );
}
const init = (m: E2bMarkers) => h.txHost.run(() => m.ensureInitialized());
const rows = async () =>
  (await sql`SELECT check_value FROM capybara.device_e2b_marker_check`.execute(pool)).rows;
async function waitForLockWait() {
  for (;;) {
    const { rows } =
      await sql`SELECT FROM pg_stat_activity WHERE wait_event_type='Lock' AND datname=current_database()`.execute(
        pool,
      );
    if (rows.length) return;
    await new Promise((r) => setImmediate(r));
  }
}

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(pg.url, 6);
  h = databaseHandles(pool, createLogger("error"));
});
afterAll(async () => {
  await pool?.destroy();
  await pg?.stop();
});

it("derives keyed markers: another secret gives other markers, and a marker needs an allocation UUID", () => {
  const a = new E2bMarkerSet(Buffer.from(A, "base64"));
  const b = new E2bMarkerSet(Buffer.from(B, "base64"));
  const id = randomUUID();
  expect(a.sandbox(id)).toMatch(/^m-[0-9a-f]{32}$/);
  expect(a.deployment("dep")).toMatch(/^d-[0-9a-f]{32}$/);
  expect(a.sandbox(id)).not.toBe(b.sandbox(id));
  expect(a.deployment("dep")).not.toBe(b.deployment("dep"));
  expect(a.sandbox(id)).toBe(new E2bMarkerSet(Buffer.from(A, "base64")).sandbox(id));
  expect(() => a.sandbox("not-a-uuid")).toThrow("E2B markers unavailable");
  expect(() => a.deployment("")).toThrow("E2B markers unavailable");
  expect(() => new E2bMarkerSet(Buffer.alloc(16))).toThrow("E2B markers unavailable");
});

describe("E2bMarkers", () => {
  it("refuses every call before the check value is stored, or without a secret", async () => {
    await expect(markers(A).markers()).rejects.toThrow("E2B markers unavailable");
    expect(await markers(A).maybeMarkers()).toBeUndefined();
    await expect(init(markers(undefined))).rejects.toThrow("E2B markers unavailable");
    expect(await rows()).toEqual([]);
  });

  it("initializes once under two concurrent first creates; the other secret is refused", async () => {
    const first = markers(A);
    let commit: () => void = () => {};
    let initialized: () => void = () => {};
    const done = new Promise<void>((r) => {
      initialized = r;
    });
    // The first create holds its transaction open after initializing.
    const a = h.txHost.run(async () => {
      await first.ensureInitialized();
      initialized();
      await new Promise<void>((r) => {
        commit = r;
      });
    });
    await done;
    const settle = (m: E2bMarkers) =>
      init(m).then(
        (set) => set instanceof E2bMarkerSet,
        (e: Error) => e.message,
      );
    const same = settle(markers(A));
    const other = settle(markers(B));
    await waitForLockWait();
    commit();
    await a;
    expect(await same).toBe(true);
    expect(await other).toBe("E2B markers unavailable");
    expect(await rows()).toHaveLength(1);
    const audits =
      await sql`SELECT FROM capybara.audit_events WHERE action='device.e2b_marker_initialized'`.execute(
        pool,
      );
    expect(audits.rows).toHaveLength(1);
    expect(await markers(A).markers()).toBeInstanceOf(E2bMarkerSet);
    expect(await markers(B).maybeMarkers()).toBeUndefined();
    expect(await markers(undefined).maybeMarkers()).toBeUndefined();
  });

  it("re-reads the stored value after the insert: without the lock, the second secret still loses", async () => {
    await sql`DELETE FROM capybara.device_e2b_marker_check`.execute(pool);
    const none = { lock: async () => {} } as unknown as E2bMarkerLock;
    let commit: () => void = () => {};
    let initialized: () => void = () => {};
    const done = new Promise<void>((r) => {
      initialized = r;
    });
    const a = h.txHost.run(async () => {
      await markers(A, none).ensureInitialized();
      initialized();
      await new Promise<void>((r) => {
        commit = r;
      });
    });
    await done;
    // It passes the absence check (the first row is uncommitted) and waits on its insert.
    const other = init(markers(B, none)).then(
      () => "initialized",
      (e: Error) => e.message,
    );
    await waitForLockWait();
    commit();
    await a;
    expect(await other).toBe("E2B markers unavailable");
    expect(await markers(A).markers()).toBeInstanceOf(E2bMarkerSet);
  });

  it("never lets the check value change, and a deleted row with E2B state refuses re-initialization", async () => {
    await expect(
      sql`UPDATE capybara.device_e2b_marker_check SET created_at=now()`.execute(pool),
    ).rejects.toThrow("The E2B marker check value is immutable");
    await sql`INSERT INTO capybara.device_cleanup_routes
 (route_version,provider,engine_id,deployment_id,endpoint_digest,credential_origin)
 VALUES (${randomUUID()},'device-e2b',${randomUUID()},${randomUUID()},${Buffer.alloc(32)},'platform')`.execute(
      pool,
    );
    await sql`DELETE FROM capybara.device_e2b_marker_check`.execute(pool);
    await expect(init(markers(B))).rejects.toThrow("E2B markers unavailable");
    await expect(init(markers(A))).rejects.toThrow("E2B markers unavailable");
    expect(await rows()).toEqual([]);
    await expect(markers(A).markers()).rejects.toThrow("E2B markers unavailable");
  });

  it("runs only inside a transaction", async () => {
    await expect(markers(A).ensureInitialized()).rejects.toThrow();
  });
});
