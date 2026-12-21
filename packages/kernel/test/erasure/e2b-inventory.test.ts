import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FakeE2BServer,
  startFakeE2B,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKeyring } from "../../src/ctx/secrets.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { CloudCredentialAdmin, CloudKeyProbe } from "../../src/erasure/cloud-credential-retire.js";
import { CloudCredentials } from "../../src/erasure/cloud-credentials.js";
import { CloudKeys } from "../../src/erasure/cloud-keys.js";
import { retireCloud } from "../../src/erasure/cloud-outcomes.js";
import type { CloudSchedule } from "../../src/erasure/cloud-schedule.js";
import {
  type DeleteOutcome,
  E2bInventory,
  E2bInventoryHost,
  type InventoryPage,
  type InventoryRoute,
} from "../../src/erasure/e2b-inventory.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { kernelMeter } from "../../src/infra/metrics/kernel-metrics.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { E2bMarkerSet } from "../../src/sandbox/e2b-markers.js";
import { reserveDeviceAllocation } from "../../src/sandbox/provider-allocation.js";
import { e2bEndpointDigest } from "../../src/sandbox/provider-transports/e2b.js";
import { E2bEndpointError } from "../../src/sandbox/provider-transports/e2b-endpoint.js";
import { type DatabaseHandles, databaseHandles } from "../helpers/database.js";

const ring = createKeyring(Buffer.alloc(32, 9), []);
const MARKERS = new E2bMarkerSet(Buffer.alloc(32, 7));
const endpoint = { apiOrigin: "https://api.e2b.invalid", domain: "e2b.invalid" };
const log = createLogger("error");

let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  rd: TestContainer,
  redis: Redis[],
  pool: ReturnType<typeof createDb>,
  h: DatabaseHandles,
  keys: CloudKeys,
  credentials: CloudCredentials,
  fake: FakeE2BServer,
  admin: string;
const dues: Date[] = [];
const schedule = { due: async (_key: unknown, date: Date) => void dues.push(date) };

/** The seam host over the fake E2B: list and the single DELETE, with the head key. */
class FakeHost extends E2bInventoryHost {
  configured = true;
  /** List every sandbox, ignoring the metadata filter (the sweep must filter by itself). */
  unfiltered = false;
  /** Replace the next DELETEs' outcomes (a timeout or an unclear reply), in order. */
  failDeletes: (() => Promise<DeleteOutcome>)[] = [];
  override placementConfigured() {
    return this.configured;
  }
  override async list(
    _route: InventoryRoute,
    apiKey: string,
    deploymentMarker: string,
    nextToken: string | undefined,
    signal: AbortSignal,
  ): Promise<InventoryPage | undefined> {
    const query = new URLSearchParams({
      ...(!this.unfiltered && { metadata: `capybara-deployment=${deploymentMarker}` }),
      state: "running,paused",
      limit: "100",
      ...(nextToken !== undefined && { nextToken }),
    });
    const res = await fetch(`${fake.url}/v2/sandboxes?${query}`, {
      headers: { "X-API-KEY": apiKey },
      signal,
    });
    if (res.status !== 200) return;
    const items = (await res.json()) as InventoryPage["items"];
    const next = res.headers.get("x-next-token");
    return next ? { items, nextToken: next } : { items };
  }
  override async deleteSandbox(
    _route: InventoryRoute,
    apiKey: string,
    sandboxId: string,
    signal: AbortSignal,
  ): Promise<DeleteOutcome> {
    const fail = this.failDeletes.shift();
    if (fail) return fail();
    const res = await fetch(`${fake.url}/sandboxes/${sandboxId}`, {
      method: "DELETE",
      headers: { "X-API-KEY": apiKey },
      signal,
    });
    return res.status === 204 || res.status === 404 ? "deleted" : "unknown";
  }
}

let host: FakeHost;
function inventory(
  opts: {
    markers?: E2bMarkerSet | undefined;
    host?: E2bInventoryHost;
    redis?: Redis;
    lock?: LockService;
  } = {},
) {
  const markers = "markers" in opts ? opts.markers : MARKERS;
  return new E2bInventory(
    h.db,
    h.txHost,
    { maybeMarkers: async () => markers },
    keys,
    schedule as unknown as CloudSchedule,
    opts.host ?? host,
    opts.lock ?? new LockService(opts.redis ?? (redis[0] as Redis), log),
    log,
  );
}
const platform = <T>(fn: () => Promise<T>) => asPlatform("test e2b inventory", fn);

beforeAll(async () => {
  [pg, rd, fake] = await Promise.all([startTestPostgres(), startTestRedis(), startFakeE2B()]);
  redis = [new Redis(rd.url), new Redis(rd.url)];
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(pg.url, 8);
  h = databaseHandles(pool, log);
  keys = new CloudKeys(h.db, ring, h.txHost);
  credentials = new CloudCredentials(h.db, h.txHost, keys);
  admin = randomUUID();
  await sql`INSERT INTO capybara.accounts(id,display_name,status,is_super_admin) VALUES (${admin},'Admin','active',true)`.execute(
    pool,
  );
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('one','one','One'),('two','two','Two')`.execute(
    pool,
  );
});
afterAll(async () => {
  await fake?.close();
  for (const r of redis ?? []) r.disconnect();
  await pool?.destroy();
  await Promise.all([pg?.stop(), rd?.stop()]);
});
beforeEach(async () => {
  host = new FakeHost();
  dues.length = 0;
  fake.sandboxes.clear();
  fake.calls.length = 0;
  // Every test sweeps its own route only: earlier routes keep no live head.
  await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE retired_at IS NULL`.execute(
    pool,
  );
  await sql`DELETE FROM capybara.device_e2b_inventory_sightings`.execute(pool);
});

async function newRoute(deployment: string = randomUUID(), version: string = randomUUID()) {
  const route = {
    route_version: version,
    provider: "device-e2b" as const,
    engine_id: randomUUID(),
    deployment_id: deployment,
    endpoint_digest: e2bEndpointDigest(endpoint.apiOrigin, endpoint.domain),
    credential_origin: "platform" as const,
  };
  await platform(() => h.db.insertInto("device_cleanup_routes").values(route).execute());
  return route;
}
type Route = Awaited<ReturnType<typeof newRoute>>;
const snapshot = (route: Route, key: string, org = "one") =>
  withOrgScope(org, () => h.txHost.run(() => credentials.snapshot(route.route_version, key)));
async function reserve(route: Route, version: string, org = "one") {
  const device = randomUUID();
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider)
 VALUES (${device},${org},'personal',${admin},'device-e2b')`.execute(pool);
  const { row } = await withOrgScope(org, () =>
    h.txHost.run(() =>
      reserveDeviceAllocation(h.db, {
        org_id: org,
        device_id: device,
        provider: "device-e2b",
        deployment_id: route.deployment_id,
        engine_id: route.engine_id,
        profile_digest: "a".repeat(64),
        resource_role: "instance",
        instance_generation: randomUUID(),
        fence: 1,
        credential_origin: "platform",
        cleanup_credential_ref: version,
        parent_fs_allocation_id: null,
      }),
    ),
  );
  return row.allocation_id;
}
async function intent(route: Route, allocation: string) {
  await sql`INSERT INTO capybara.device_create_intents
 (org_id,allocation_id,source_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,fence,
 route_version,credential_origin,platform_version,request_digest,dispatch_lease,dispatch_until)
 SELECT org_id,allocation_id,allocation_id,provider,deployment_id::uuid,engine_id::uuid,instance_generation,resource_role,created_at,
 fence,${route.route_version},'platform',cleanup_credential_ref,${randomBytes(32)},gen_random_uuid(),now()+interval '1 hour'
 FROM capybara.device_provider_allocations WHERE allocation_id=${allocation}`.execute(pool);
}
async function identify(allocation: string, sandbox: string) {
  await sql`UPDATE capybara.device_create_intents SET dispatched_at=now() WHERE allocation_id=${allocation}`.execute(
    pool,
  );
  await sql`UPDATE capybara.device_create_intents SET phase='identified',engine_resource_id=${sandbox} WHERE allocation_id=${allocation}`.execute(
    pool,
  );
  await sql`UPDATE capybara.device_provider_allocations SET state='bound',engine_resource_id=${sandbox} WHERE allocation_id=${allocation}`.execute(
    pool,
  );
}
const setState = (allocation: string, state: string) =>
  sql`UPDATE capybara.device_provider_allocations SET state=${state} WHERE allocation_id=${allocation}`.execute(
    pool,
  );
/** A sandbox listed in E2B under this deployment's markers for `allocation`. */
function sandbox(
  route: Route,
  allocation: string,
  markers: E2bMarkerSet = MARKERS,
  deployment: string = markers.deployment(route.deployment_id),
) {
  const id = `i${randomBytes(9).toString("hex")}`;
  fake.sandboxes.set(id, {
    id,
    templateID: "t",
    metadata: {
      "capybara-sandbox-name": markers.sandbox(allocation),
      "capybara-deployment": deployment,
    },
    state: "paused",
    timeout: 300,
    autoPause: true,
    envdAccessToken: "x",
    root: join(tmpdir(), `fake-e2b-none-${id}`),
  });
  return id;
}
/** Moves every sighting's first sighting back past the 10-minute gate (PG time). */
const age = () =>
  sql`UPDATE capybara.device_e2b_inventory_sightings SET first_seen_at=now()-interval '11 minutes'`.execute(
    pool,
  );
/** Moves every attempt back past its retry backoff (the first: 10 minutes). */
const ageAttempts = () =>
  sql`UPDATE capybara.device_e2b_inventory_sightings SET attempted_at=now()-interval '11 minutes' WHERE attempted_at IS NOT NULL`.execute(
    pool,
  );
async function sightings() {
  const { rows } = await sql<{
    sandbox_id: string;
    phase: string;
  }>`SELECT sandbox_id,phase FROM capybara.device_e2b_inventory_sightings ORDER BY sandbox_id`.execute(
    pool,
  );
  return rows;
}
const deletes = () => fake.calls.filter((c) => c.method === "DELETE").map((c) => c.path);
function counters() {
  const added: { name: string; attrs: unknown }[] = [];
  const meter = kernelMeter();
  const real = meter.createCounter.bind(meter);
  const spy = vi.spyOn(meter, "createCounter").mockImplementation((name, o) => {
    const counter = real(name, o);
    return {
      ...counter,
      add: (n: number, attrs?: unknown) => {
        for (let i = 0; i < n; i++) added.push({ name, attrs });
      },
    } as typeof counter;
  });
  return { added, restore: () => spy.mockRestore() };
}

describe("E2B inventory sweep", () => {
  it("never touches reserved, pending or bound allocations; unknown markers are only counted", async () => {
    const route = await newRoute();
    const version = await snapshot(route, fake.apiKey);
    const reserved = await reserve(route, version);
    const pending = await reserve(route, version);
    await intent(route, pending);
    const bound = await reserve(route, version);
    await intent(route, bound);
    const live = [sandbox(route, reserved), sandbox(route, pending), sandbox(route, bound)];
    await identify(bound, live[2] as string);
    const stray = sandbox(route, randomUUID());
    const metrics = counters();
    try {
      for (let i = 0; i < 2; i++) {
        const report = await inventory().run();
        expect(report).toMatchObject({ unknown: 1, staged: 0, deletedWithHead: 0 });
        await age();
      }
      expect(metrics.added).toContainEqual({
        name: "capybara.device.e2b_orphans",
        attrs: { reason: "unknown" },
      });
    } finally {
      metrics.restore();
    }
    expect(await sightings()).toEqual([]);
    expect(deletes()).toEqual([]);
    expect([...fake.sandboxes.keys()].sort()).toEqual([...live, stray].sort());
  });

  it("a clone with another secret lists and matches none of this deployment's sandboxes", async () => {
    const route = await newRoute();
    const version = await snapshot(route, fake.apiKey);
    const dead = await reserve(route, version);
    await setState(dead, "retired");
    const id = sandbox(route, dead);
    const other = new E2bMarkerSet(Buffer.alloc(32, 8));
    for (let i = 0; i < 2; i++) {
      expect(await inventory({ markers: other }).run()).toMatchObject({ unknown: 0, staged: 0 });
      await age();
    }
    expect(await sightings()).toEqual([]);
    expect(fake.sandboxes.has(id)).toBe(true);
  });

  it("a clone with the same secret but none of the allocations reports unknown markers only", async () => {
    const route = await newRoute();
    await snapshot(route, fake.apiKey);
    // The clone's database lacks the allocations the listed sandboxes name.
    const ids = [sandbox(route, randomUUID()), sandbox(route, randomUUID())];
    for (let i = 0; i < 2; i++) {
      expect(await inventory().run()).toMatchObject({ unknown: 2, deletedWithHead: 0, staged: 0 });
      await age();
    }
    expect(deletes()).toEqual([]);
    expect([...fake.sandboxes.keys()].sort()).toEqual(ids.sort());
  });

  it("without verified markers or with a closed host, refuses and records unavailable once", async () => {
    const route = await newRoute();
    const version = await snapshot(route, fake.apiKey);
    const dead = await reserve(route, version);
    await setState(dead, "retired");
    sandbox(route, dead);
    const metrics = counters();
    try {
      expect(await inventory({ markers: undefined }).run()).toMatchObject({
        unavailable: "markers",
      });
      expect(await inventory({ host: new E2bInventoryHost() }).run()).toMatchObject({
        unavailable: "closed",
      });
      host.configured = true;
      host.list = async () => undefined;
      expect(await inventory().run()).toMatchObject({ unavailable: "closed" });
    } finally {
      metrics.restore();
    }
    expect(
      metrics.added.filter(
        (m) =>
          m.name === "capybara.device.e2b_inventory_unavailable" &&
          (m.attrs as { reason: string }).reason !== "no_head",
      ),
    ).toEqual([
      {
        name: "capybara.device.e2b_inventory_unavailable",
        attrs: { reason: "markers", placement: "configured" },
      },
      {
        name: "capybara.device.e2b_inventory_unavailable",
        attrs: { reason: "closed", placement: "none" },
      },
      {
        name: "capybara.device.e2b_inventory_unavailable",
        attrs: { reason: "closed", placement: "configured" },
      },
    ]);
    expect(await sightings()).toEqual([]);
  });

  it("acts only on a second sighting at least 10 minutes (PG time) after the first, then stages on the pin", async () => {
    const route = await newRoute();
    const version = await snapshot(route, fake.apiKey);
    const dead = await reserve(route, version);
    await setState(dead, "retired");
    const id = sandbox(route, dead);
    expect(await inventory().run()).toMatchObject({ staged: 0 });
    expect(await inventory().run()).toMatchObject({ staged: 0 });
    expect(await sightings()).toEqual([{ sandbox_id: id, phase: "seen" }]);
    await sql`UPDATE capybara.device_e2b_inventory_sightings SET first_seen_at=now()-interval '9 minutes'`.execute(
      pool,
    );
    expect(await inventory().run()).toMatchObject({ staged: 0 });
    await age();
    expect(await inventory().run()).toMatchObject({ staged: 1, deletedWithHead: 0 });
    expect(await sightings()).toEqual([{ sandbox_id: id, phase: "staged" }]);
    // Path (a): staged for cloud erasure recovery on the allocation's own pin, no direct DELETE.
    const { rows } = await sql<{
      platform_version: string;
      route_version: string;
    }>`SELECT c.platform_version,c.route_version FROM capybara.device_cleanup_recovery c
 JOIN capybara.device_cleanup_resources r USING (key_version,digest) WHERE r.engine_resource_id=${id}`.execute(
      pool,
    );
    expect(rows).toEqual([{ platform_version: version, route_version: route.route_version }]);
    expect(dues).toHaveLength(2);
    expect(deletes()).toEqual([]);
    const audits = await sql<{
      detail: unknown;
    }>`SELECT detail FROM capybara.audit_events WHERE action='device.cloud_orphan_found' AND target=${dead}`.execute(
      pool,
    );
    expect(audits.rows).toEqual([{ detail: { sandboxId: id, path: "recovery" } }]);
    // Staged once: while recovery holds it, a later listing does nothing.
    expect(await inventory().run()).toMatchObject({ staged: 0, deletedWithHead: 0 });
    expect(deletes()).toEqual([]);
    // Recovery was abandoned (its resource row goes) but the sandbox is still listed: path (b).
    await platform(() =>
      h.txHost.run(async () => {
        const key = await h.db
          .selectFrom("device_cleanup_resources")
          .select(["key_version", "digest"])
          .where("engine_resource_id", "=", id)
          .executeTakeFirstOrThrow();
        await retireCloud(h.db.db, key, "abandoned");
      }),
    );
    expect(await inventory().run()).toMatchObject({ staged: 0, deletedWithHead: 1 });
    expect(deletes()).toEqual([`/sandboxes/${id}`]);
    expect(await sightings()).toEqual([]);
  });

  it("drops a staged sighting once a complete listing no longer shows it", async () => {
    const route = await newRoute();
    const version = await snapshot(route, fake.apiKey);
    const dead = await reserve(route, version);
    await setState(dead, "retired");
    const id = sandbox(route, dead);
    await inventory().run();
    await age();
    expect(await inventory().run()).toMatchObject({ staged: 1 });
    fake.sandboxes.delete(id);
    await inventory().run();
    expect(await sightings()).toEqual([]);
  });

  it("after a 401 retire, deletes with the newer head key and leaves no identified intent", async () => {
    const route = await newRoute();
    const old = await snapshot(route, `e2b_old_${randomBytes(8).toString("hex")}`);
    const allocation = await reserve(route, old);
    await intent(route, allocation);
    const id = sandbox(route, allocation);
    await identify(allocation, id);
    class Dead extends CloudKeyProbe {
      protected override async send() {
        return { status: 401, body: { code: 401, message: "Invalid API key" } };
      }
    }
    const retire = new CloudCredentialAdmin(h.db, h.txHost, h.adminLock, keys, new Dead());
    expect(await retire.retire(admin, old, endpoint)).toEqual({ retired: true, proven: true });
    const head = await snapshot(route, fake.apiKey);
    expect(head).not.toBe(old);
    const metrics = counters();
    try {
      await inventory().run();
      await age();
      expect(await inventory().run()).toMatchObject({ deletedWithHead: 1, staged: 0 });
    } finally {
      metrics.restore();
    }
    expect(fake.sandboxes.has(id)).toBe(false);
    expect(deletes()).toEqual([`/sandboxes/${id}`]);
    const intents = await sql<{
      phase: string;
    }>`SELECT phase FROM capybara.device_create_intents WHERE allocation_id=${allocation}`.execute(
      pool,
    );
    expect(intents.rows).toEqual([{ phase: "deleted" }]);
    expect(await sightings()).toEqual([]);
    const audits = await sql<{
      action: string;
      detail: unknown;
    }>`SELECT action,detail FROM capybara.audit_events WHERE target=${allocation} AND action LIKE 'device.cloud_orphan_%' ORDER BY action`.execute(
      pool,
    );
    expect(audits.rows).toEqual([
      {
        action: "device.cloud_orphan_deleted_with_head",
        detail: { sandboxId: id, headVersion: head },
      },
      {
        action: "device.cloud_orphan_found",
        // PG time: the dispatch deadline is an hour ahead, so the age clamps to 0.
        detail: { sandboxId: id, path: "head", ageSeconds: 0 },
      },
    ]);
    expect(metrics.added).toContainEqual({
      name: "capybara.device.e2b_orphans",
      attrs: { reason: "late_create" },
    });
  });

  it("writes the attempt before the DELETE; an unclear outcome is resolved by the next listing, a 404 meaning deleted", async () => {
    const route = await newRoute();
    const old = await snapshot(route, `e2b_old_${randomBytes(8).toString("hex")}`);
    const [a, b] = [await reserve(route, old), await reserve(route, old)];
    for (const x of [a, b]) await setState(x, "retired");
    await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE version_id=${old}`.execute(
      pool,
    );
    await snapshot(route, fake.apiKey);
    const [sa, sb] = [sandbox(route, a as string), sandbox(route, b as string)];
    await inventory().run();
    await age();
    // The attempt is committed before the call: the host sees phase deleting.
    const during: unknown[] = [];
    host.failDeletes = [
      async () => {
        during.push(await sightings());
        throw new Error("timeout");
      },
      async () => "unknown",
    ];
    expect(await inventory().run()).toMatchObject({ outcomeUnknown: 2, deletedWithHead: 0 });
    expect(during[0]).toContainEqual(expect.objectContaining({ phase: "deleting" }));
    expect(await sightings()).toEqual(
      [
        { sandbox_id: sa, phase: "outcome_unknown" },
        { sandbox_id: sb, phase: "outcome_unknown" },
      ].sort((x, y) => x.sandbox_id.localeCompare(y.sandbox_id)),
    );
    expect(fake.sandboxes.size).toBe(2);
    // Backed off: the next complete listing retries nothing until the attempt is 10 min old.
    expect(await inventory().run()).toMatchObject({ outcomeUnknown: 0, deletedWithHead: 0 });
    expect(deletes()).toEqual([]);
    await ageAttempts();
    // Never replayed blindly: a truncated listing that omits them sends nothing.
    const complete = host.list.bind(host);
    host.list = async () => ({ items: [], nextToken: "more" });
    expect(await inventory().run()).toMatchObject({ truncated: 1, outcomeUnknown: 0 });
    expect(deletes()).toEqual([]);
    host.list = complete;
    // One is gone already (E2B answers 404), the other is still listed: both end deleted.
    fake.sandboxes.delete(sa);
    expect(await inventory().run()).toMatchObject({ deletedWithHead: 2 });
    expect(deletes().sort()).toEqual([`/sandboxes/${sa}`, `/sandboxes/${sb}`].sort());
    expect(await sightings()).toEqual([]);
    expect(fake.sandboxes.size).toBe(0);
  });

  it.each(["", "   ", "empty-page"])(
    "retains a page-two sighting on invalid continuation %j",
    async (token) => {
      const route = await newRoute();
      const dead = await reserve(route, await snapshot(route, fake.apiKey));
      await setState(dead, "retired");
      const id = sandbox(route, dead);
      await inventory().run();
      const prior = [{ sandbox_id: id, phase: "seen" }];
      expect(await sightings()).toEqual(prior);
      const requestFor = vi
        .fn()
        .mockResolvedValueOnce({
          status: 200,
          body: token === "empty-page" ? [] : [{ sandboxID: "other", metadata: {} }],
          nextToken: token === "empty-page" ? "2" : token,
        })
        .mockResolvedValueOnce({
          status: 200,
          body: [{ sandboxID: id, metadata: fake.sandboxes.get(id)?.metadata }],
        });
      const sender = new E2bInventoryHost({
        e2bEndpoint: () => ({ cleanup: () => ({ requestFor }) }) as never,
      });
      const report = await inventory({ host: sender }).run();
      expect(await sightings()).toEqual(prior);
      expect(report.truncated).toBe(1);
      expect(requestFor).toHaveBeenCalledOnce();
    },
  );

  it("counts a truncated listing and deletes nothing it did not list completely", async () => {
    const paged = await startFakeE2B({ apiKey: fake.apiKey, pageSize: 1 });
    const route = await newRoute();
    const version = await snapshot(route, fake.apiKey);
    const real = fake;
    try {
      fake = paged;
      const ids: string[] = [];
      for (let i = 0; i < 51; i++) ids.push(sandbox(route, randomUUID()));
      const metrics = counters();
      try {
        expect(await inventory().run()).toMatchObject({ truncated: 1, unknown: 50 });
      } finally {
        metrics.restore();
      }
      expect(metrics.added).toContainEqual({
        name: "capybara.device.e2b_inventory_truncated",
        attrs: undefined,
      });
      expect(paged.sandboxes.size).toBe(51);
      expect(version).toBeTruthy();
    } finally {
      fake = real;
      await paged.close();
    }
  });

  it("deletes at most 20 per org per run across both paths; a replica holding the org lock keeps the other out", async () => {
    const route = await newRoute();
    const old = await snapshot(route, `e2b_old_${randomBytes(8).toString("hex")}`);
    const staging: string[] = [];
    for (let i = 0; i < 12; i++) staging.push(await reserve(route, old));
    await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE version_id=${old}`.execute(
      pool,
    );
    const head = await snapshot(route, fake.apiKey);
    const headed: string[] = [];
    for (let i = 0; i < 13; i++) headed.push(await reserve(route, head));
    // The first 12 pin the retired version (path b), the others the open head (path a).
    for (const x of [...staging, ...headed]) {
      await setState(x, "retired");
      sandbox(route, x);
    }
    const other: string[] = [];
    for (let i = 0; i < 3; i++) other.push(await reserve(route, head, "two"));
    for (const x of other) {
      await setState(x, "retired");
      sandbox(route, x);
    }
    await inventory().run();
    await age();
    // Another replica holds org one's lock: this run does nothing for org one, all of org two.
    const held = await new LockService(redis[1] as Redis, log).acquire("device-e2b-inventory-one", {
      ttlMs: 60_000,
    });
    expect(held).toBeDefined();
    try {
      const blocked = await inventory().run();
      expect(blocked.staged + blocked.deletedWithHead).toBe(3);
    } finally {
      await held?.release();
    }
    const phases = async (org: string) =>
      (
        await sql<{
          phase: string;
          n: number;
        }>`SELECT phase,count(*)::int AS n FROM capybara.device_e2b_inventory_sightings WHERE org_id=${org} GROUP BY 1 ORDER BY 1`.execute(
          pool,
        )
      ).rows;
    expect(await phases("one")).toEqual([{ phase: "seen", n: 25 }]);
    const first = await inventory().run();
    expect(first.staged + first.deletedWithHead).toBe(20);
    const next = await inventory().run();
    expect(next.staged + next.deletedWithHead).toBe(5);
    const paths = deletes();
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toHaveLength(12);
  });

  it("keeps budget for fresh orphans: stuck unresolved DELETEs retry at most 5 per run, with backoff", async () => {
    const route = await newRoute();
    const old = await snapshot(route, `e2b_old_${randomBytes(8).toString("hex")}`);
    const stuck: string[] = [];
    for (let i = 0; i < 20; i++) stuck.push(await reserve(route, old));
    await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE version_id=${old}`.execute(
      pool,
    );
    const head = await snapshot(route, fake.apiKey);
    for (const x of stuck) {
      await setState(x, "retired");
      sandbox(route, x);
    }
    await inventory().run();
    await age();
    // E2B refuses every DELETE (the head key does not work there): all 20 stay unresolved.
    const refuse = () => Array.from({ length: 30 }, () => async () => "unknown" as const);
    host.failDeletes = refuse();
    const metrics = counters();
    try {
      expect(await inventory().run()).toMatchObject({ outcomeUnknown: 20 });
      const fresh = await reserve(route, head);
      await setState(fresh, "retired");
      const id = sandbox(route, fresh);
      await inventory().run();
      await age();
      await ageAttempts();
      host.failDeletes = refuse();
      expect(await inventory().run()).toMatchObject({ outcomeUnknown: 5, staged: 1 });
      expect(await sightings()).toContainEqual({ sandbox_id: id, phase: "staged" });
      // The 5 retried rows back off further (20 min after a second attempt): the next 5 are
      // the ones tried once.
      await ageAttempts();
      host.failDeletes = refuse();
      expect(await inventory().run()).toMatchObject({ outcomeUnknown: 5 });
    } finally {
      metrics.restore();
    }
    expect(
      metrics.added.filter((m) => m.name === "capybara.device.e2b_orphans_outcome_unknown"),
    ).toHaveLength(30);
    const { rows } = await sql<{
      attempts: number;
      n: number;
    }>`SELECT attempts,count(*)::int AS n FROM capybara.device_e2b_inventory_sightings WHERE attempts>0 GROUP BY 1 ORDER BY 1`.execute(
      pool,
    );
    expect(rows).toEqual([
      { attempts: 1, n: 10 },
      { attempts: 2, n: 10 },
    ]);
  });

  it("never re-claims a DELETE another run attempted recently", async () => {
    const route = await newRoute();
    const old = await snapshot(route, `e2b_old_${randomBytes(8).toString("hex")}`);
    const dead = await reserve(route, old);
    await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE version_id=${old}`.execute(
      pool,
    );
    await snapshot(route, fake.apiKey);
    await setState(dead, "retired");
    const id = sandbox(route, dead);
    await inventory().run();
    await age();
    // Another run claimed it and its DELETE may still be in flight.
    await sql`UPDATE capybara.device_e2b_inventory_sightings SET phase='deleting',attempted_at=now(),attempts=1`.execute(
      pool,
    );
    expect(await inventory().run()).toMatchObject({ deletedWithHead: 0, outcomeUnknown: 0 });
    expect(deletes()).toEqual([]);
    await ageAttempts();
    expect(await inventory().run()).toMatchObject({ deletedWithHead: 1 });
    expect(deletes()).toEqual([`/sandboxes/${id}`]);
  });

  it("refuses a DELETE another replica claimed between classification and action", async () => {
    const route = await newRoute();
    const old = await snapshot(route, `e2b_old_${randomBytes(8).toString("hex")}`);
    const dead = await reserve(route, old);
    await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE version_id=${old}`.execute(
      pool,
    );
    await snapshot(route, fake.apiKey);
    await setState(dead, "retired");
    const id = sandbox(route, dead);
    await inventory().run();
    await age();
    class Racing extends LockService {
      override async acquire(...args: Parameters<LockService["acquire"]>) {
        await sql`UPDATE capybara.device_e2b_inventory_sightings SET phase='deleting',attempted_at=now(),attempts=1`.execute(
          pool,
        );
        return super.acquire(...args);
      }
    }
    const lock = new Racing(redis[0] as Redis, log);
    expect(await inventory({ lock }).run()).toMatchObject({
      deletedWithHead: 0,
      outcomeUnknown: 0,
    });
    expect(deletes()).toEqual([]);
    expect(await sightings()).toEqual([{ sandbox_id: id, phase: "deleting" }]);
  });

  it("decides again under the lock: an allocation alive again by then is never touched", async () => {
    const route = await newRoute();
    const old = await snapshot(route, `e2b_old_${randomBytes(8).toString("hex")}`);
    const headless = await reserve(route, old);
    await intent(route, headless);
    await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE version_id=${old}`.execute(
      pool,
    );
    const head = await snapshot(route, fake.apiKey);
    const pinned = await reserve(route, head);
    await intent(route, pinned);
    // Both creates were given up (reserved with a terminal intent is dead): one abandoned on
    // its retired key, one proven to have had no effect.
    await sql`UPDATE capybara.device_create_intents SET phase='abandoned_unresolved' WHERE allocation_id=${headless}`.execute(
      pool,
    );
    await sql`UPDATE capybara.device_create_intents SET phase='no_effect' WHERE allocation_id=${pinned}`.execute(
      pool,
    );
    const ids = [sandbox(route, headless), sandbox(route, pinned)];
    await inventory().run();
    await age();
    expect((await sightings()).map((r) => r.phase)).toEqual(["seen", "seen"]);
    // Between classification and action, a late reply binds both (they are alive again).
    class Reviving extends LockService {
      override async acquire(...args: Parameters<LockService["acquire"]>) {
        for (const [i, x] of [headless, pinned].entries())
          await sql`UPDATE capybara.device_provider_allocations SET state='bound',engine_resource_id=${ids[i]} WHERE allocation_id=${x}`.execute(
            pool,
          );
        return super.acquire(...args);
      }
    }
    const lock = new Reviving(redis[0] as Redis, log);
    expect(await inventory({ lock }).run()).toMatchObject({ staged: 0, deletedWithHead: 0 });
    expect(deletes()).toEqual([]);
    expect((await sightings()).map((r) => r.phase)).toEqual(["seen", "seen"]);
    expect([...fake.sandboxes.keys()].sort()).toEqual([...ids].sort());
  });

  it("filters the listing by its own deployment marker even when E2B does not", async () => {
    const route = await newRoute();
    const version = await snapshot(route, fake.apiKey);
    const dead = await reserve(route, version);
    await setState(dead, "retired");
    // The allocation's marker, under another deployment's marker.
    const foreign = sandbox(route, dead, MARKERS, MARKERS.deployment(randomUUID()));
    host.unfiltered = true;
    for (let i = 0; i < 2; i++) {
      expect(await inventory().run()).toMatchObject({ staged: 0, unknown: 0 });
      await age();
    }
    expect(await sightings()).toEqual([]);
    expect(fake.sandboxes.has(foreign)).toBe(true);
  });

  it("matches markers across the deployment's E2B routes but acts only within the allocation's route", async () => {
    const deployment = randomUUID();
    // The other route sorts first, so it sees the sandbox before the allocation's own route.
    const suffix = () => randomBytes(6).toString("hex");
    const moved = await newRoute(deployment, `00000000-0000-4000-8000-${suffix()}`);
    const mine = await newRoute(deployment, `ffffffff-ffff-4fff-bfff-${suffix()}`);
    const version = await snapshot(mine, fake.apiKey);
    await snapshot(moved, fake.apiKey);
    const dead = await reserve(mine, version);
    await setState(dead, "retired");
    // One team behind both routes: each listing sees the sandbox.
    sandbox(mine, dead);
    const metrics = counters();
    try {
      for (let i = 0; i < 2; i++) {
        expect(await inventory().run()).toMatchObject({ unknown: 0 });
        await age();
      }
    } finally {
      metrics.restore();
    }
    expect(metrics.added.filter((m) => m.name === "capybara.device.e2b_orphans")).toEqual([
      { name: "capybara.device.e2b_orphans", attrs: { reason: "late_create" } },
    ]);
    const { rows } = await sql<{
      route_version: string;
    }>`SELECT route_version FROM capybara.device_e2b_inventory_sightings`.execute(pool);
    expect(rows).toEqual([{ route_version: mine.route_version }]);
  });

  it("records a route without a working head key as unavailable (no_head), with the placement", async () => {
    const route = await newRoute();
    const version = await snapshot(route, fake.apiKey);
    const dead = await reserve(route, version);
    await setState(dead, "retired");
    sandbox(route, dead);
    await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE version_id=${version}`.execute(
      pool,
    );
    const metrics = counters();
    try {
      const report = await inventory().run();
      expect(report.noHead).toBeGreaterThanOrEqual(1);
      expect(report.unavailable).toBeUndefined();
      host.configured = false;
      await inventory().run();
    } finally {
      metrics.restore();
    }
    const placements = metrics.added
      .filter((m) => m.name === "capybara.device.e2b_inventory_unavailable")
      .map((m) => m.attrs as { reason: string; placement: string });
    expect(placements.every((a) => a.reason === "no_head")).toBe(true);
    expect(new Set(placements.map((a) => a.placement))).toEqual(new Set(["configured", "none"]));
    expect(await sightings()).toEqual([]);
  });

  it("skips a route whose endpoint changed (reason endpoint) and closes on any other refusal", async () => {
    const route = await newRoute();
    const version = await snapshot(route, fake.apiKey);
    const dead = await reserve(route, version);
    await setState(dead, "retired");
    sandbox(route, dead);
    class Moved extends FakeHost {
      reason: "endpoint" | "wire" = "endpoint";
      override async list(): Promise<InventoryPage | undefined> {
        throw new E2bEndpointError(this.reason);
      }
    }
    const moved = new Moved();
    const del = vi.spyOn(moved, "deleteSandbox");
    const metrics = counters();
    try {
      const report = await inventory({ host: moved }).run();
      expect(report.unreachable).toBeGreaterThanOrEqual(1);
      expect(report.unavailable).toBeUndefined();
      moved.reason = "wire";
      expect((await inventory({ host: moved }).run()).unavailable).toBe("closed");
    } finally {
      metrics.restore();
    }
    const reasons = metrics.added
      .filter((m) => m.name === "capybara.device.e2b_inventory_unavailable")
      .map((m) => (m.attrs as { reason: string }).reason);
    expect(reasons).toContain("endpoint");
    expect(del).not.toHaveBeenCalled();
    expect(await sightings()).toEqual([]);
  });
});
