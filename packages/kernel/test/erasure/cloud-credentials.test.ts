import { randomBytes, randomUUID } from "node:crypto";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupDigestAad, createKeyring } from "../../src/ctx/secrets.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import {
  CloudCredentialAdmin,
  CloudKeyProbe,
  isE2bUnauthorized,
  type KeyEndpoint,
} from "../../src/erasure/cloud-credential-retire.js";
import { CloudCredentials } from "../../src/erasure/cloud-credentials.js";
import { CloudKeys } from "../../src/erasure/cloud-keys.js";
import { recordOrphan, retireCloud } from "../../src/erasure/cloud-outcomes.js";
import { CloudSweep } from "../../src/erasure/cloud-sweep.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { reserveDeviceAllocation } from "../../src/sandbox/provider-allocation.js";
import { e2bEndpointDigest } from "../../src/sandbox/provider-transports/e2b.js";
import { type DatabaseHandles, databaseHandles } from "../helpers/database.js";

const ring = createKeyring(Buffer.alloc(32, 9), []);
const CANARY = `canary-e2b-key-${randomBytes(8).toString("hex")}`;
const endpoint: KeyEndpoint = { apiOrigin: "https://api.e2b.invalid", domain: "e2b.invalid" };

let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  pool: ReturnType<typeof createDb>,
  h: DatabaseHandles,
  keys: CloudKeys,
  credentials: CloudCredentials,
  admin: string;
const replies: { status: number; body: unknown }[] = [];
const probed: string[] = [];
class FakeProbe extends CloudKeyProbe {
  protected override async send(endpoint: { apiOrigin: string }, apiKey: string) {
    const url = `${endpoint.apiOrigin}/v2/sandboxes?limit=1`;
    probed.push(`${url} ${apiKey === CANARY ? "canary" : "other"}`);
    return replies.shift();
  }
}
const platform = <T>(fn: () => Promise<T>) => asPlatform("test cloud credentials", fn);
function retirement(probe: CloudKeyProbe = new FakeProbe()) {
  return new CloudCredentialAdmin(h.db, h.txHost, h.adminLock, keys, probe);
}

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(pg.url, 6);
  h = databaseHandles(pool, createLogger("error"));
  keys = new CloudKeys(h.db, ring, h.txHost);
  credentials = new CloudCredentials(h.db, h.txHost, keys);
  admin = randomUUID();
  await sql`INSERT INTO capybara.accounts(id,display_name,status,is_super_admin) VALUES (${admin},'Admin','active',true)`.execute(
    pool,
  );
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('one','one','One')`.execute(pool);
});
afterAll(async () => {
  await pool?.destroy();
  await pg?.stop();
});

async function newRoute() {
  const route = {
    route_version: randomUUID(),
    provider: "device-e2b" as const,
    engine_id: randomUUID(),
    deployment_id: randomUUID(),
    endpoint_digest: e2bEndpointDigest(endpoint.apiOrigin, endpoint.domain),
    credential_origin: "platform" as const,
  };
  await platform(() => h.db.insertInto("device_cleanup_routes").values(route).execute());
  return route;
}
type Route = Awaited<ReturnType<typeof newRoute>>;
const snapshot = (route: Route, key: string) =>
  withOrgScope("one", () => h.txHost.run(() => credentials.snapshot(route.route_version, key)));
function versions(route: Route) {
  return platform(() =>
    h.db
      .selectFrom("device_cleanup_credentials")
      .select(["version_id", "seq", "retired_at"])
      .where("route_version", "=", route.route_version)
      .orderBy("seq")
      .execute(),
  );
}
function reserve(route: Route, version: string, device: string = randomUUID()) {
  return withOrgScope("one", () =>
    h.txHost.run(() =>
      reserveDeviceAllocation(h.db, {
        org_id: "one",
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
}
/** A create intent pinning the allocation's version, as the create producer writes it. */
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
/** Polls until another backend waits on a row lock (no fixed sleep). */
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
const releaser = () =>
  new CloudSweep(h.db, h.txHost, undefined as never, undefined as never, undefined as never);
async function seedDevice(id: string) {
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider)
 VALUES (${id},'one','personal',${admin},'device-e2b')`.execute(pool);
}

describe("snapshot", () => {
  it("compares only the head: A → B → A gives three versions and the live key is the head", async () => {
    const route = await newRoute();
    const a1 = await snapshot(route, "key-a");
    expect(await snapshot(route, "key-a")).toBe(a1);
    const b = await snapshot(route, "key-b");
    const a2 = await snapshot(route, "key-a");
    expect(new Set([a1, b, a2]).size).toBe(3);
    const rows = await versions(route);
    expect(rows.map((r) => r.version_id)).toEqual([a1, b, a2]);
    expect(await snapshot(route, "key-a")).toBe(a2);
  });

  it("keeps matching the head under its own digest key after a digest-key rotation", async () => {
    const route = await newRoute();
    const first = await snapshot(route, "key-r");
    await platform(() =>
      h.txHost.run(async () => {
        const newest = "ffffffff-ffff-4fff-bfff-ffffffffffff";
        const wrapped = ring.wrap(randomBytes(32), cleanupDigestAad(newest));
        await h.db
          .insertInto("device_cleanup_digest_keys")
          .values({
            version_id: newest,
            master_key_id: wrapped.masterKeyId,
            ciphertext: wrapped.data,
          })
          .onConflict((c) => c.doNothing())
          .execute();
      }),
    );
    expect(await snapshot(route, "key-r")).toBe(first);
  });

  it("refuses a retired head that still matches the live key", async () => {
    const route = await newRoute();
    const version = await snapshot(route, "key-dead");
    await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE version_id=${version}`.execute(
      pool,
    );
    await expect(snapshot(route, "key-dead")).rejects.toThrow("Cloud credential unavailable");
    expect(await snapshot(route, "key-new")).not.toBe(version);
  });

  it("keeps refusing a retired key after release deleted its version, and after another key", async () => {
    const route = await newRoute();
    const leaked = await snapshot(route, "key-leaked");
    expect(await retirement().retire(admin, leaked)).toEqual({ retired: true, proven: false });
    await releaser().release();
    expect(await versions(route)).toEqual([]);
    await expect(snapshot(route, "key-leaked")).rejects.toThrow("Cloud credential unavailable");
    const next = await snapshot(route, "key-next");
    await expect(snapshot(route, "key-leaked")).rejects.toThrow("Cloud credential unavailable");
    expect((await versions(route)).map((r) => r.version_id)).toEqual([next]);
    // the tombstone is never changed or deleted
    await expect(
      sql`DELETE FROM capybara.device_cleanup_retired_fingerprints WHERE route_version=${route.route_version}`.execute(
        pool,
      ),
    ).rejects.toThrow("Immutable device cleanup identity");
  });

  it("holds a reused head FOR SHARE: a release meanwhile skips it, so the create's reservation still pins it", async () => {
    const route = await newRoute();
    const version = await snapshot(route, "key-share");
    let commit: () => void = () => {};
    let snapped: () => void = () => {};
    const held = new Promise<void>((r) => {
      snapped = r;
    });
    const create = withOrgScope("one", () =>
      h.txHost.run(async () => {
        const reused = await credentials.snapshot(route.route_version, "key-share");
        snapped();
        await new Promise<void>((r) => {
          commit = r;
        });
        await reserveDeviceAllocation(h.db, {
          org_id: "one",
          device_id: randomUUID(),
          provider: "device-e2b",
          deployment_id: route.deployment_id,
          engine_id: route.engine_id,
          profile_digest: "a".repeat(64),
          resource_role: "instance",
          instance_generation: randomUUID(),
          fence: 1,
          credential_origin: "platform",
          cleanup_credential_ref: reused,
          parent_fs_allocation_id: null,
        });
      }),
    );
    await held;
    await releaser().release();
    expect((await versions(route)).map((r) => r.version_id)).toEqual([version]);
    commit();
    await create;
    await releaser().release();
    expect((await versions(route)).map((r) => r.version_id)).toEqual([version]);
  });

  it("never stores the key or exposes its fingerprint in the list", async () => {
    const route = await newRoute();
    const version = await snapshot(route, CANARY);
    const raw = await sql<{
      row: string;
    }>`SELECT row_to_json(c)::text AS row FROM capybara.device_cleanup_credentials c WHERE version_id=${version}`.execute(
      pool,
    );
    expect(raw.rows[0]?.row).not.toContain(CANARY);
    const listed = await retirement().list();
    const item = listed.items.find((i) => i.id === version);
    expect(item).toMatchObject({ route: route.route_version, provider: "device-e2b", head: true });
    expect(JSON.stringify(listed)).not.toMatch(/fingerprint|canary/);
  });
});

describe("pins", () => {
  it("refuses a missing or retired version at reservation and opens only the allocation's own pin", async () => {
    const route = await newRoute();
    await expect(reserve(route, randomUUID())).rejects.toThrow(
      "Device credential version unavailable",
    );
    const version = await snapshot(route, "key-open");
    const { row } = await reserve(route, version);
    const other = await reserve(route, await snapshot(route, "key-other"));
    await withOrgScope("one", async () => {
      expect(
        await credentials.open("one", row.allocation_id, "kernel", "device-e2b", version),
      ).toEqual({ apiKey: "key-open" });
      await expect(
        credentials.open("one", other.row.allocation_id, "kernel", "device-e2b", version),
      ).rejects.toThrow("Cloud credential unavailable");
      expect(await credentials.describe("one", row.allocation_id)).toMatchObject({
        version,
        endpointDigest: route.endpoint_digest.toString("hex"),
      });
    });
    await withOrgScope("two", async () => {
      await expect(
        credentials.open("one", row.allocation_id, "kernel", "device-e2b", version),
      ).rejects.toThrow();
    });
    await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE version_id=${version}`.execute(
      pool,
    );
    await expect(reserve(route, version)).rejects.toThrow("Device credential version unavailable");
    await withOrgScope("one", async () => {
      await expect(
        credentials.open("one", row.allocation_id, "kernel", "device-e2b", version),
      ).rejects.toThrow("Cloud cleanup material unavailable");
    });
  });

  it("references the pin: a version an allocation pins cannot be deleted, and retirement is one-way", async () => {
    const route = await newRoute();
    const version = await snapshot(route, "key-fk");
    await reserve(route, version);
    await expect(
      sql`DELETE FROM capybara.device_cleanup_credentials WHERE version_id=${version}`.execute(
        pool,
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await sql`UPDATE capybara.device_cleanup_credentials SET retired_at='2000-01-01' WHERE version_id=${version}`.execute(
      pool,
    );
    const [row] = await versions(route);
    expect(row?.retired_at?.getFullYear()).toBeGreaterThan(2000);
    await expect(
      sql`UPDATE capybara.device_cleanup_credentials SET retired_at=NULL WHERE version_id=${version}`.execute(
        pool,
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("lets only a retired allocation drop its pin", async () => {
    const route = await newRoute();
    const { row } = await reserve(route, await snapshot(route, "key-drop"));
    const drop = () =>
      sql`UPDATE capybara.device_provider_allocations SET cleanup_credential_ref=NULL WHERE allocation_id=${row.allocation_id}`.execute(
        pool,
      );
    await expect(drop()).rejects.toMatchObject({ code: "23514" });
    await setState(row.allocation_id, "retired");
    await drop();
    await expect(
      sql`UPDATE capybara.device_provider_allocations SET cleanup_credential_ref=gen_random_uuid() WHERE allocation_id=${row.allocation_id}`.execute(
        pool,
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("guards intents: the origin must match the allocation's, and a platform abandon needs a pending intent and a retired version", async () => {
    const route = await newRoute();
    const version = await snapshot(route, "key-guard");
    const { row } = await reserve(route, version);
    await expect(
      sql`INSERT INTO capybara.device_create_intents
 (org_id,allocation_id,source_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,fence,
 route_version,credential_origin,platform_version,request_digest,dispatch_lease,dispatch_until)
 SELECT org_id,allocation_id,allocation_id,provider,deployment_id::uuid,engine_id::uuid,instance_generation,resource_role,created_at,
 fence,${route.route_version},'keyless',NULL,${randomBytes(32)},gen_random_uuid(),now()+interval '1 hour'
 FROM capybara.device_provider_allocations WHERE allocation_id=${row.allocation_id}`.execute(pool),
    ).rejects.toThrow();
    await intent(route, row.allocation_id);
    const abandon = () =>
      sql`UPDATE capybara.device_create_intents SET phase='abandoned_unresolved',claim_until=NULL
 WHERE allocation_id=${row.allocation_id}`.execute(pool);
    // pending, but the version is not retired
    await expect(abandon()).rejects.toThrow();
    await identify(row.allocation_id, "sbxguard");
    await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE version_id=${version}`.execute(
      pool,
    );
    // retired version, but the intent is identified
    await expect(abandon()).rejects.toThrow();
  });

  it("serializes a retire with a concurrent reservation: the retire sees the committed pin", async () => {
    const route = await newRoute();
    const version = await snapshot(route, "key-race");
    let release: () => void = () => {};
    let reserved: () => void = () => {};
    const held = new Promise<void>((r) => {
      reserved = r;
    });
    const reservation = withOrgScope("one", () =>
      h.txHost.run(async () => {
        await reserveDeviceAllocation(h.db, {
          org_id: "one",
          device_id: randomUUID(),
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
        });
        reserved();
        await new Promise<void>((r) => {
          release = r;
        });
      }),
    );
    await held;
    const retire = retirement().retire(admin, version);
    // The retire blocks on the version row (held FOR SHARE) until the reservation commits.
    await waitForLockWait();
    release();
    await reservation;
    await expect(retire).rejects.toMatchObject({ code: "device.credential_in_use" });
    expect((await versions(route))[0]?.retired_at).toBeNull();
  });

  it("serializes a reservation behind a retire: the reservation sees the retired version", async () => {
    const route = await newRoute();
    const version = await snapshot(route, "key-race-2");
    let reservation: Promise<unknown> | undefined;
    await pool.transaction().execute(async (tx) => {
      await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE version_id=${version}`.execute(
        tx,
      );
      reservation = reserve(route, version).catch((e: unknown) => e);
      await waitForLockWait();
    });
    expect(await reservation).toMatchObject({ message: "Device credential version unavailable" });
  });
});

describe("release", () => {
  it("keeps a pinned version, then releases it once its allocation is retired, never tripping the reference", async () => {
    const route = await newRoute();
    const version = await snapshot(route, "key-release");
    const { row } = await reserve(route, version);
    const sweep = new CloudSweep(
      h.db,
      h.txHost,
      undefined as never,
      undefined as never,
      undefined as never,
    );
    await sweep.release();
    expect(await versions(route)).toHaveLength(1);
    await setState(row.allocation_id, "retired");
    await sweep.release();
    expect(await versions(route)).toEqual([]);
    const [allocation] = (
      await sql<{
        cleanup_credential_ref: string | null;
      }>`SELECT cleanup_credential_ref FROM capybara.device_provider_allocations WHERE allocation_id=${row.allocation_id}`.execute(
        pool,
      )
    ).rows;
    expect(allocation).toEqual({ cleanup_credential_ref: null });
  });

  it("keeps a version an intent names, in any phase", async () => {
    const route = await newRoute();
    const version = await snapshot(route, "key-intent");
    const { row } = await reserve(route, version);
    await intent(route, row.allocation_id);
    await setState(row.allocation_id, "retired");
    const sweep = new CloudSweep(
      h.db,
      h.txHost,
      undefined as never,
      undefined as never,
      undefined as never,
    );
    await sweep.release();
    expect(await versions(route)).toHaveLength(1);
  });
});

describe("retire", () => {
  it("only marks an unpinned version and is audited with ids only", async () => {
    const route = await newRoute();
    const version = await snapshot(route, CANARY);
    expect(await retirement().retire(admin, version)).toEqual({ retired: true, proven: false });
    const [row] = await versions(route);
    expect(row?.retired_at).not.toBeNull();
    const audits = await sql<{
      detail: unknown;
      target: string;
    }>`SELECT detail,target FROM capybara.audit_events WHERE action='device.credential_retired' AND target=${version}`.execute(
      pool,
    );
    expect(audits.rows).toEqual([{ target: version, detail: { proven: false } }]);
    expect(JSON.stringify(audits.rows)).not.toContain(CANARY);
    await expect(retirement().retire(randomUUID(), version)).rejects.toThrow();
    await expect(retirement().retire(admin, randomUUID())).rejects.toMatchObject({
      code: "device.credential_not_found",
    });
  });

  it("records the real proof: an unpinned key proven dead is audited as proven", async () => {
    const route = await newRoute();
    const version = await snapshot(route, CANARY);
    replies.push({ status: 401, body: { code: 401, message: "Invalid API key" } });
    expect(await retirement().retire(admin, version, endpoint)).toEqual({
      retired: true,
      proven: true,
    });
    const audits = await sql<{
      detail: unknown;
    }>`SELECT detail FROM capybara.audit_events WHERE action='device.credential_retired' AND target=${version}`.execute(
      pool,
    );
    expect(audits.rows).toEqual([{ detail: { proven: true } }]);
  });

  it("serializes a retire behind a snapshot on the route lock: the retire sees the committed head", async () => {
    const route = await newRoute();
    const first = await snapshot(route, "key-before");
    let commit: () => void = () => {};
    let snapped: () => void = () => {};
    const held = new Promise<void>((r) => {
      snapped = r;
    });
    let head = "";
    const create = withOrgScope("one", () =>
      h.txHost.run(async () => {
        head = await credentials.snapshot(route.route_version, "key-after");
        snapped();
        await new Promise<void>((r) => {
          commit = r;
        });
      }),
    );
    await held;
    const retire = retirement().retire(admin, first);
    await waitForLockWait();
    commit();
    await create;
    expect(await retire).toEqual({ retired: true, proven: false });
    const rows = await versions(route);
    expect(rows.map((r) => [r.version_id, r.retired_at !== null])).toEqual([
      [first, true],
      [head, false],
    ]);
  });

  it("refuses a pinned version without a proven-dead key: no proof, a bare 401, a wrong endpoint, a live key", async () => {
    const route = await newRoute();
    const version = await snapshot(route, CANARY);
    await reserve(route, version);
    probed.length = 0;
    const attempts: [KeyEndpoint | undefined, { status: number; body: unknown } | undefined][] = [
      [undefined, undefined],
      [endpoint, { status: 401, body: "Unauthorized" }],
      [
        { ...endpoint, domain: "other.invalid" },
        { status: 401, body: { code: 401, message: "x" } },
      ],
      [endpoint, { status: 200, body: { sandboxes: [] } }],
    ];
    for (const [target, reply] of attempts) {
      replies.length = 0;
      if (reply) replies.push(reply);
      const error = await retirement()
        .retire(admin, version, target)
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "device.credential_in_use" });
      expect(String((error as Error).message)).not.toContain(CANARY);
    }
    // Only the matching endpoints were probed, each with the pinned key itself.
    expect(probed).toEqual([
      "https://api.e2b.invalid/v2/sandboxes?limit=1 canary",
      "https://api.e2b.invalid/v2/sandboxes?limit=1 canary",
    ]);
    expect((await versions(route))[0]?.retired_at).toBeNull();
    // Production never proves a key dead until the reviewed sender is wired.
    await expect(
      retirement(new CloudKeyProbe()).retire(admin, version, endpoint),
    ).rejects.toMatchObject({ code: "device.credential_in_use" });
  });

  it("after an E2B 401 strands nothing: every pin ends retired or abandoned with an orphan record", async () => {
    const route = await newRoute();
    const version = await snapshot(route, CANARY);
    const devices = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const id of devices) await seedDevice(id);
    const [pendingDevice, identifiedDevice, retiringDevice, retiredDevice] = devices as [
      string,
      string,
      string,
      string,
    ];
    const pending = (await reserve(route, version, pendingDevice)).row;
    await intent(route, pending.allocation_id);
    const identified = (await reserve(route, version, identifiedDevice)).row;
    await intent(route, identified.allocation_id);
    await identify(identified.allocation_id, "sbidentified");
    const retiring = (await reserve(route, version, retiringDevice)).row;
    await sql`UPDATE capybara.device_provider_allocations SET state='bound',engine_resource_id='sbretiring' WHERE allocation_id=${retiring.allocation_id}`.execute(
      pool,
    );
    await setState(retiring.allocation_id, "retiring");
    const retired = (await reserve(route, version, retiredDevice)).row;
    await setState(retired.allocation_id, "retired");
    // Erasure work pinning the same version: one recovery row and one lookup row.
    const target = {
      provider: route.provider,
      engine_id: route.engine_id,
      deployment_id: route.deployment_id,
      engine_resource_id: "sbrecovery",
    };
    const lookupFields = {
      provider: route.provider,
      engine_id: route.engine_id,
      deployment_id: route.deployment_id,
      route_version: route.route_version,
      credential_origin: "platform" as const,
      allocation_id: randomUUID(),
      instance_generation: randomUUID(),
      resource_role: "instance" as const,
      platform_version: version,
      fence: "9",
    };
    await platform(() =>
      h.txHost.run(async () => {
        const key = await keys.register(target);
        await h.db
          .insertInto("device_cleanup_resources")
          .values({ ...key, ...target })
          .execute();
        await h.db
          .insertInto("device_cleanup_recovery")
          .values({
            ...key,
            route_version: route.route_version,
            credential_origin: "platform",
            platform_version: version,
            master_key_id: null,
            ciphertext: null,
            fence: 3,
          })
          .execute();
        const created_at = new Date("2025-01-02T00:00:00.000Z");
        const lookupKey = await keys.register({
          ...lookupFields,
          created_at_exact: (created_at.getTime() / 1000).toFixed(6),
        });
        await h.db
          .insertInto("device_cleanup_lookups")
          .values({ ...lookupKey, ...lookupFields, created_at })
          .execute();
      }),
    );
    replies.length = 0;
    replies.push({ status: 401, body: { code: 401, message: "Invalid API key" } });
    expect(await retirement().retire(admin, version, endpoint)).toEqual({
      retired: true,
      proven: true,
    });

    const intents = await sql<{
      allocation_id: string;
      phase: string;
    }>`SELECT allocation_id,phase FROM capybara.device_create_intents WHERE platform_version=${version} ORDER BY phase`.execute(
      pool,
    );
    expect(intents.rows).toEqual([
      { allocation_id: pending.allocation_id, phase: "abandoned_unresolved" },
      { allocation_id: identified.allocation_id, phase: "identified" },
    ]);
    const allocations = await sql<{
      state: string;
    }>`SELECT state FROM capybara.device_provider_allocations WHERE platform_credential_ref=${version}`.execute(
      pool,
    );
    expect(allocations.rows.every((r) => r.state === "retired")).toBe(true);
    const marked = await sql<{
      id: string;
    }>`SELECT id FROM capybara.devices WHERE engine_unauthorized_at IS NOT NULL AND id IN (${sql.join(devices)}) ORDER BY id`.execute(
      pool,
    );
    expect(marked.rows.map((r) => r.id)).toEqual(
      [pendingDevice, identifiedDevice, retiringDevice].sort(),
    );
    const orphans = await platform(() =>
      h.db
        .selectFrom("device_orphan_records")
        .select(["allocation_id", "cleanup_resource_id", "reason"])
        .where("engine_id", "=", route.engine_id)
        .execute(),
    );
    const listed = (r: { allocation_id: string | null; cleanup_resource_id: string | null }) =>
      r.allocation_id ?? r.cleanup_resource_id;
    expect(orphans.every((r) => r.reason === "key_revoked")).toBe(true);
    expect(orphans.map(listed).sort()).toEqual(
      [
        pending.allocation_id,
        identified.allocation_id,
        retiring.allocation_id,
        lookupFields.allocation_id,
        "sbidentified",
        "sbretiring",
        "sbrecovery",
      ].sort(),
    );
    // Nothing un-retired names the version any more, and no live work row survives.
    for (const table of ["device_cleanup_recovery", "device_cleanup_lookups"])
      expect(
        (
          await sql`SELECT FROM ${sql.id("capybara", table)} WHERE platform_version=${version}`.execute(
            pool,
          )
        ).rows,
      ).toEqual([]);
    const audits = await sql<{
      detail: unknown;
    }>`SELECT detail FROM capybara.audit_events WHERE action='device.credential_retired' AND target=${version}`.execute(
      pool,
    );
    expect(audits.rows).toEqual([
      {
        detail: {
          proven: true,
          counts: { pendingIntents: 1, allocations: 3, recovery: 1, lookups: 1 },
        },
      },
    ]);
    expect(JSON.stringify(audits.rows)).not.toContain(CANARY);
  });
});

it("lists abandoned recovery by its engine resource id", async () => {
  const route = await newRoute();
  const target = {
    provider: route.provider,
    engine_id: route.engine_id,
    deployment_id: route.deployment_id,
    engine_resource_id: "sbabandoned",
  };
  await platform(() =>
    h.txHost.run(async () => {
      const key = await keys.register(target);
      await h.db
        .insertInto("device_cleanup_resources")
        .values({ ...key, ...target })
        .execute();
      await retireCloud(h.db.db, key, "abandoned");
    }),
  );
  expect(
    await platform(() =>
      h.db
        .selectFrom("device_orphan_records")
        .select(["allocation_id", "cleanup_resource_id", "reason", "created_at"])
        .where("engine_id", "=", route.engine_id)
        .execute(),
    ),
  ).toEqual([
    {
      allocation_id: null,
      cleanup_resource_id: "sbabandoned",
      reason: "erasure_abandoned",
      created_at: null,
    },
  ]);
});

it("keeps a record already listed past the 720 h window, and ties the reason to the record kind", async () => {
  const allocation = randomUUID();
  const engine = {
    provider: "device-e2b" as const,
    deployment_id: randomUUID(),
    engine_id: randomUUID(),
  };
  const old = randomUUID();
  await pool.transaction().execute(async (tx) => {
    await sql`INSERT INTO capybara.device_orphan_records
 (orphan_id,allocation_id,reason,provider,deployment_id,engine_id,instance_generation,resource_role,created_at)
 VALUES (${old},${allocation},'create_unresolved','device-e2b',${engine.deployment_id},${engine.engine_id},gen_random_uuid(),'instance',now()-interval '900 hours')`.execute(
      tx,
    );
    await sql`INSERT INTO capybara.device_orphan_expiry(orphan_id,abandoned_at) VALUES (${old},now()-interval '800 hours')`.execute(
      tx,
    );
  });
  const visible = async () =>
    (
      await sql<{
        n: number;
      }>`SELECT count(*)::int AS n FROM capybara.device_orphan_expiry`.execute(pool)
    ).rows[0]?.n;
  const before = await visible();
  await platform(() =>
    h.txHost.run(() =>
      recordOrphan(h.db.db, "key_revoked", {
        ...engine,
        allocation_id: allocation,
        instance_generation: randomUUID(),
        resource_role: "instance",
        created_at: new Date(Date.now() - 3_600_000),
      }),
    ),
  );
  expect(await visible()).toBe(before);
  await expect(
    pool.transaction().execute(async (tx) => {
      const id = randomUUID();
      await sql`INSERT INTO capybara.device_orphan_records
 (orphan_id,cleanup_resource_id,reason,provider,deployment_id,engine_id)
 VALUES (${id},'sbxkind','create_multiple','device-e2b',${engine.deployment_id},${engine.engine_id})`.execute(
        tx,
      );
      await sql`INSERT INTO capybara.device_orphan_expiry(orphan_id) VALUES (${id})`.execute(tx);
    }),
  ).rejects.toThrow(/check constraint/);
});

it("treats only an E2B-format 401 as proof", () => {
  expect(isE2bUnauthorized({ status: 401, body: { code: 401, message: "bad key" } })).toBe(true);
  expect(isE2bUnauthorized({ status: 401, body: { code: 401, message: "x", extra: 1 } })).toBe(
    false,
  );
  expect(isE2bUnauthorized({ status: 403, body: { code: 403, message: "x" } })).toBe(false);
  expect(isE2bUnauthorized({ status: 401, body: "Unauthorized" })).toBe(false);
  expect(isE2bUnauthorized(undefined)).toBe(false);
});
