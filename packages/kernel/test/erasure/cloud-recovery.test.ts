import { randomUUID } from "node:crypto";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createKeyring } from "../../src/ctx/secrets.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { CloudKeys } from "../../src/erasure/cloud-keys.js";
import { CloudAbandonment } from "../../src/erasure/cloud-outcomes.js";
import { CloudErasureHost, CloudRecovery } from "../../src/erasure/cloud-recovery.js";
import type { CloudSchedule } from "../../src/erasure/cloud-schedule.js";
import { DeviceCleanupAllowance } from "../../src/extensions/isolated/lanes.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { databaseHandles } from "../helpers/database.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  pool: ReturnType<typeof createDb>,
  handles: ReturnType<typeof databaseHandles>,
  keys: CloudKeys;
const route = {
  provider: "device-docker",
  engine_id: randomUUID(),
  deployment_id: randomUUID(),
  route_version: randomUUID(),
  credential_origin: "keyless",
  endpoint_digest: Buffer.alloc(32, 1),
} as const;
const platform = <T>(fn: () => Promise<T>) => asPlatform("Test cloud erasure", fn);
beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(pg.url, 5);
  handles = databaseHandles(pool, createLogger("error"));
  keys = new CloudKeys(handles.db, createKeyring(Buffer.alloc(32, 5), []), handles.txHost);
  await platform(() => handles.db.insertInto("device_cleanup_routes").values(route).execute());
});
afterAll(async () => {
  await pool?.destroy();
  await pg?.stop();
});

const due = vi.fn(async () => {});
function worker(host = new CloudErasureHost(), allowance = new DeviceCleanupAllowance()) {
  return new CloudRecovery(
    handles.db,
    handles.txHost,
    keys,
    { due } as unknown as CloudSchedule,
    allowance,
    host,
  );
}
async function seed(failures = 0) {
  const { provider, engine_id, deployment_id, route_version, credential_origin } = route;
  const target = { provider, engine_id, deployment_id, engine_resource_id: randomUUID() };
  return platform(() =>
    handles.txHost.run(async () => {
      const key = await keys.register(target);
      await handles.db
        .insertInto("device_cleanup_resources")
        .values({ ...key, ...target })
        .execute();
      await handles.db
        .insertInto("device_cleanup_recovery")
        .values({
          ...key,
          route_version,
          credential_origin,
          platform_version: null,
          master_key_id: null,
          ciphertext: null,
          fence: 3,
          failures,
        })
        .execute();
      return key;
    }),
  );
}
function state(key: Awaited<ReturnType<typeof seed>>) {
  return platform(() =>
    handles.db
      .selectFrom("device_cleanup_recovery")
      .selectAll()
      .where("digest", "=", key.digest)
      .executeTakeFirst(),
  );
}
it("fails closed and charges a duplicate delivery only once", async () => {
  const key = await seed();
  await Promise.all([worker().run(key), worker().run(key)]);
  expect(await state(key)).toMatchObject({
    claim_generation: "1",
    claim_until: null,
    failures: 1,
    phase: "stop",
  });
});
it("charges a lost lease once at the cap and drops the live identity", async () => {
  const key = await seed(19);
  await platform(() =>
    handles.db
      .updateTable("device_cleanup_recovery")
      .set({ claim_generation: "1", claim_until: sql<Date>`now()-interval '1 second'` })
      .where("digest", "=", key.digest)
      .execute(),
  );
  await Promise.all([worker().run(key), worker().run(key)]);
  expect(await state(key)).toBeUndefined();
});

const ownership = {
  independentExactInspection: true,
  exclusiveImmutable: true,
  uniqueMatch: true,
  fullMarkerAndRole: true,
};
const observed = { authenticated: true, fresh: true, futureStartsExcluded: true };
const absent = {
  ...observed,
  state: "absent",
  documentedMissing: true,
  noOutstandingCreate: true,
  noOwnershipMatches: true,
  inventory: "docker_all_containers_and_volumes",
} as const;

it("rechecks stopped ownership and requires exhaustive absence after a lost delete response", async () => {
  const key = await seed(18);
  const host = new CloudErasureHost();
  const stop = vi.spyOn(host, "stop").mockResolvedValue();
  const remove = vi.spyOn(host, "deleteStopped").mockRejectedValue(new Error("lost reply"));
  const inspect = vi
    .spyOn(host, "inspect")
    .mockImplementationOnce(async (target) => ({
      ...target,
      ...observed,
      ...ownership,
      state: "running",
      dependenciesCleared: true,
    }))
    .mockImplementationOnce(async (target) => ({
      ...target,
      ...observed,
      ...ownership,
      state: "stopped",
      dependenciesCleared: true,
    }))
    .mockImplementationOnce(async (target) => ({ ...target, ...absent, documentedMissing: false }))
    .mockImplementationOnce(async (target) => ({ ...target, ...absent }));
  const recovery = worker(host);
  await recovery.run(key);
  expect(await state(key)).toMatchObject({ phase: "deleting", failures: 1 });
  for (const failures of [2, undefined]) {
    await platform(() =>
      handles.db
        .updateTable("device_cleanup_recovery")
        .set({ retry_at: sql<Date>`now()` })
        .where("digest", "=", key.digest)
        .execute(),
    );
    await recovery.run(key);
    expect((await state(key))?.failures).toBe(failures);
  }
  expect(stop).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledOnce();
  expect(inspect).toHaveBeenCalledTimes(4);
  expect(await state(key)).toBeUndefined();
});

it("rejects raw handles and paused or substituted targets", async () => {
  const host = new CloudErasureHost();
  await expect(
    host.deleteStopped({} as never, { signal: new AbortController().signal, credential: null }),
  ).rejects.toThrow();
  const remove = vi.spyOn(host, "deleteStopped");
  const stop = vi.spyOn(host, "stop");
  vi.spyOn(host, "inspect")
    .mockImplementationOnce(async (target) => ({
      ...target,
      ...observed,
      ...ownership,
      state: "paused",
      dependenciesCleared: true,
    }))
    .mockImplementationOnce(async (target) => ({
      ...target,
      ...observed,
      ...ownership,
      state: "stopped",
      dependenciesCleared: true,
      engine_id: randomUUID(),
    }));
  await worker(host).run(await seed());
  await worker(host).run(await seed());
  expect(remove).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
});

async function lookup(failures = 0, age = 0) {
  const { provider, engine_id, deployment_id, route_version, credential_origin } = route;
  const fields = {
    provider,
    engine_id,
    deployment_id,
    route_version,
    credential_origin,
    allocation_id: randomUUID(),
    instance_generation: randomUUID(),
    resource_role: "instance" as const,
    platform_version: null,
    fence: "9",
  };
  return platform(() =>
    handles.txHost.run(async () => {
      const created_at = new Date("2025-01-02T00:00:00.000Z");
      const key = await keys.register({
        ...fields,
        created_at_exact: (created_at.getTime() / 1000).toFixed(6),
      });
      const row = await handles.db
        .insertInto("device_cleanup_lookups")
        .values({
          ...key,
          ...fields,
          created_at,
          failures,
          staged_at: sql<Date>`now()-${age}*interval '1 hour'`,
          retry_at: sql<Date>`now()-${age}*interval '1 hour'`,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return { key, row };
    }),
  );
}
const finality = { authenticated: true, terminal: true, lateSendExcluded: true };
it("promotes a verified lookup once, retaining the original cutoff and requiring a separate stop claim", async () => {
  const { key, row } = await lookup(12, 72);
  const host = new CloudErasureHost();
  const id = randomUUID();
  const observe = vi.spyOn(host, "lookup").mockImplementation(async (request) => ({
    ...request,
    ...finality,
    result: "identified",
    engine_resource_id: id,
    inspected: { ...request, ...ownership, engine_resource_id: id },
  }));
  const stop = vi.spyOn(host, "stop");
  await Promise.all([worker(host).run(key), worker(host).run(key)]);
  expect(observe).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
  const promoted = await platform(() =>
    handles.db
      .selectFrom("device_cleanup_resources as r")
      .innerJoin("device_cleanup_recovery as w", "w.digest", "r.digest")
      .selectAll("w")
      .where("r.engine_resource_id", "=", id)
      .executeTakeFirstOrThrow(),
  );
  expect(promoted).toMatchObject({
    phase: "stop",
    fence: row.fence,
    route_version: row.route_version,
    staged_at: row.staged_at,
    claim_generation: "1",
  });
  expect(
    await platform(() =>
      handles.db
        .selectFrom("device_cleanup_lookups")
        .select("phase")
        .where("digest", "=", key.digest)
        .executeTakeFirst(),
    ),
  ).toBeUndefined();
});

it("does not accept no-effect from a live sender or copied marker evidence", async () => {
  const host = new CloudErasureHost();
  const id = randomUUID();
  const probe = vi
    .spyOn(host, "lookup")
    .mockImplementationOnce(async (request) => ({
      ...request,
      ...finality,
      result: "no_effect",
      lateSendExcluded: false,
    }))
    .mockImplementationOnce(async (request) => ({
      ...request,
      ...finality,
      result: "identified",
      engine_resource_id: id,
      inspected: { ...request, ...ownership, uniqueMatch: false, engine_resource_id: id },
    }));
  for (const age of [0, 1, 168]) {
    const { key, row } = await lookup(19, age);
    await Promise.all([worker(host).run(key), worker(host).run(key)]);
    expect(
      await platform(() =>
        handles.db
          .selectFrom("device_orphan_records")
          .select("allocation_id")
          .where("allocation_id", "=", row.allocation_id)
          .execute(),
      ),
    ).toHaveLength(1);
  }
  expect(probe).toHaveBeenCalledTimes(2);
});

it("checks admin and exact claim, rolls back the candidate and ignores a late result after abandonment", async () => {
  const { key, row } = await lookup();
  const host = new CloudErasureHost();
  const admin = randomUUID();
  await sql`INSERT INTO capybara.accounts(id,display_name,status,is_super_admin) VALUES (${admin},'Admin','active',true)`.execute(
    pool,
  );
  const service = new CloudAbandonment(handles.db, handles.txHost, handles.adminLock);
  const waiting = deferred();
  const release = deferred();
  vi.spyOn(host, "lookup").mockImplementation(async (request) => {
    waiting.resolve();
    await release.promise;
    return { ...request, ...finality, result: "no_effect" };
  });
  const attempt = worker(host).run(key);
  await waiting.promise;
  try {
    await expect(platform(() => service.abandon(randomUUID(), key, "1"))).rejects.toThrow();
    expect(await platform(() => service.abandon(admin, key, "0"))).toBe(false);
    await expect(
      platform(() =>
        handles.txHost.run(async () => {
          await service.abandon(admin, key, "1");
          throw new Error("rollback");
        }),
      ),
    ).rejects.toThrow("rollback");
    expect(await platform(() => service.abandon(admin, key, "1"))).toBe(true);
    expect(await platform(() => service.abandon(admin, key, "1"))).toBe(false);
  } finally {
    release.resolve();
    await attempt;
  }
  expect(
    await platform(() =>
      handles.db
        .selectFrom("device_orphan_records")
        .select("allocation_id")
        .where("allocation_id", "=", row.allocation_id)
        .execute(),
    ),
  ).toHaveLength(1);
  expect(
    await platform(() =>
      handles.db
        .selectFrom("audit_events")
        .select(["org_id", "actor_account_id", "detail"])
        .where("action", "=", "device.cloud_erasure_abandonment")
        .execute(),
    ),
  ).toEqual([{ org_id: null, actor_account_id: null, detail: { count: 1 } }]);
});

it("rejects a host that substitutes the target in place", async () => {
  const host = new CloudErasureHost();
  vi.spyOn(host, "inspect").mockImplementation(async (target) => {
    target.engine_resource_id = randomUUID();
    return { ...target, ...observed, ...ownership, state: "stopped", dependenciesCleared: true };
  });
  const remove = vi.spyOn(host, "deleteStopped");
  await worker(host).run(await seed());
  expect(remove).not.toHaveBeenCalled();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

it("ends only the exact lookup on a terminal no-effect proof", async () => {
  const { key, row } = await lookup(19);
  const host = new CloudErasureHost();
  vi.spyOn(host, "lookup").mockImplementation(async (req) => ({
    ...req,
    ...finality,
    result: "no_effect",
  }));
  await worker(host).run(key);
  await platform(async () => {
    expect(
      await handles.db
        .selectFrom("device_cleanup_lookups")
        .select("phase")
        .where("digest", "=", key.digest)
        .execute(),
    ).toHaveLength(0);
    expect(
      await handles.db
        .selectFrom("device_orphan_records")
        .select("allocation_id")
        .where("allocation_id", "=", row.allocation_id)
        .execute(),
    ).toHaveLength(0);
    expect(
      await handles.db
        .selectFrom("device_cleanup_digests")
        .select("digest")
        .where("digest", "=", key.digest)
        .execute(),
    ).toHaveLength(1);
  });
});

it("clips six-hour backoff to the original retention deadline", async () => {
  for (const [failures, age, seconds] of [
    [0, 0, 60],
    [1, 0, 120],
    [11, 0, 21600],
    [12, 167, 3600],
  ] as const) {
    const { key } = await lookup(failures, age);
    await worker().run(key);
    const result = await platform(() =>
      handles.db
        .selectFrom("device_cleanup_lookups")
        .select(sql<number>`round(extract(epoch from retry_at-now()))::int`.as("delay"))
        .where("digest", "=", key.digest)
        .executeTakeFirstOrThrow(),
    );
    expect(result.delay).toBeLessThanOrEqual(seconds);
    expect(result.delay).toBeGreaterThan(seconds - 5);
  }
});

it("does not charge permit overflow or start after the direct pass deadline", async () => {
  const allowance = new DeviceCleanupAllowance();
  const ready = deferred();
  const release = deferred();
  const blocker = allowance.tryRunErasure(
    async () => {
      ready.resolve();
      await release.promise;
    },
    new AbortController().signal,
    performance.now() + 10000,
    () => {},
  );
  await ready.promise;
  const key = await seed();
  const recovery = worker(new CloudErasureHost(), allowance);
  try {
    await recovery.run(key);
    expect(await state(key)).toMatchObject({ claim_generation: "0", failures: 0 });
  } finally {
    release.resolve();
    await blocker;
  }
  await recovery.run(key, performance.now());
  expect(await state(key)).toMatchObject({ claim_generation: "0", failures: 0 });
});

it("refuses promotion to an already-live or spent resource without rewriting its recovery state", async () => {
  const existing = await seed(19);
  const target = await platform(() =>
    handles.db
      .selectFrom("device_cleanup_resources")
      .select("engine_resource_id")
      .where("digest", "=", existing.digest)
      .executeTakeFirstOrThrow(),
  );
  const host = new CloudErasureHost();
  vi.spyOn(host, "lookup").mockImplementation(async (request) => ({
    ...request,
    ...finality,
    ...target,
    result: "identified",
    inspected: { ...request, ...ownership, ...target },
  }));
  for (const live of [true, false]) {
    const { key } = await lookup();
    await worker(host).run(key);
    expect(
      await platform(() =>
        handles.db
          .selectFrom("device_cleanup_lookups")
          .select(["phase", "failures"])
          .where("digest", "=", key.digest)
          .executeTakeFirstOrThrow(),
      ),
    ).toEqual({ phase: "lookup", failures: 1 });
    if (live) {
      expect(await state(existing)).toMatchObject({ failures: 19, claim_generation: "0" });
      await worker().run(existing);
    }
    expect(await state(existing)).toBeUndefined();
  }
});
