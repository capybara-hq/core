import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createKeyring, rewrapToCurrentMasterKey } from "../../src/ctx/secrets.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { CloudKeys } from "../../src/erasure/cloud-keys.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { handlesFor } from "../helpers/identity.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let pool: ReturnType<typeof createDb>;
const old = randomBytes(32);
const ring = createKeyring(old, []);
const fresh = randomBytes(32);
const rotation = createKeyring(fresh, [old]);
beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  pool = createDb(pg.url, 4);
});
afterAll(async () => {
  await pool?.destroy();
  await pg?.stop();
});

it("rewraps the independent deployment digest key without changing its identity", () =>
  asPlatform("test cleanup rewrap", async () => {
    const handles = handlesFor(pool);
    const version_id = randomUUID();
    const aad = `device_cleanup_digest_keys\0${version_id}`;
    const secret = randomBytes(32);
    const sealed = ring.wrap(secret, aad);
    await handles.db
      .insertInto("device_cleanup_digest_keys")
      .values({ version_id, master_key_id: sealed.masterKeyId, ciphertext: sealed.data })
      .execute();
    await rewrapToCurrentMasterKey(handles, rotation);
    const row = await handles.db
      .selectFrom("device_cleanup_digest_keys")
      .selectAll()
      .where("version_id", "=", version_id)
      .executeTakeFirstOrThrow();
    expect(row.master_key_id).toBe(rotation.currentId);
    expect(rotation.unwrap(row.master_key_id, row.ciphertext, aad)).toEqual(secret);
    await handles.db
      .deleteFrom("device_cleanup_digest_keys")
      .where("version_id", "=", version_id)
      .execute();
  }));

function setup() {
  const { db, txHost } = handlesFor(pool);
  return {
    db,
    txHost,
    keys: new CloudKeys(db, ring, txHost),
    rotated: new CloudKeys(db, createKeyring(fresh, []), txHost),
  };
}
const engine = {
  provider: "device-docker",
  engine_id: randomUUID(),
  deployment_id: randomUUID(),
} as const;
const unavailable = "Cloud cleanup material unavailable";
it("serializes bootstrap and rejects a spent identity after changing the digest write key", () =>
  asPlatform("test registration", async () => {
    const { db, keys, txHost } = setup();
    const target = { ...engine, engine_resource_id: randomUUID() };
    const register = () =>
      txHost.run(async () => {
        const key = await keys.register(target);
        await db
          .insertInto("device_cleanup_resources")
          .values({ ...target, ...key })
          .onConflict((oc) => oc.doNothing())
          .execute();
        return key;
      });
    const [first, second] = await Promise.all([register(), register()]);
    expect(second).toEqual(first);
    expect(await db.selectFrom("device_cleanup_digest_keys").selectAll().execute()).toHaveLength(1);
    const version_id = "ffffffff-ffff-ffff-ffff-ffffffffffff";
    const sealed = ring.wrap(randomBytes(32), `device_cleanup_digest_keys\0${version_id}`);
    await db
      .insertInto("device_cleanup_digest_keys")
      .values({ version_id, ciphertext: sealed.data, master_key_id: sealed.masterKeyId })
      .execute();
    expect(await register()).toEqual(first);
    expect(
      (await txHost.run(() => keys.register({ ...target, engine_resource_id: randomUUID() })))
        .key_version,
    ).toBe(version_id);
    await db.deleteFrom("device_cleanup_resources").where("digest", "=", first.digest).execute();
    await expect(register()).rejects.toThrow(unavailable);
    await expect(keys.register(target)).rejects.toThrow();
  }));

async function snapshot(route_version: string) {
  const { db, keys, txHost } = setup();
  const org_id = "cleanup";
  const allocation_id = randomUUID(),
    org_version = randomUUID(),
    engine_resource_id = randomUUID(),
    plain = randomBytes(32);
  const org_ciphertext = await txHost.run(() =>
    keys.sealOrg({ org_id, allocation_id, org_version, route_version }, plain),
  );
  await sql`insert into capybara.device_provider_allocations
 (org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin,cleanup_credential_ref)
 values (${org_id},${allocation_id},${randomUUID()},${engine.provider},${engine.deployment_id},${engine.engine_id},repeat('a',64),'instance',gen_random_uuid(),9,'org',${org_version})`.execute(
    db.db,
  );
  await sql`insert into capybara.device_create_intents
 (org_id,allocation_id,source_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,fence,
 route_version,credential_origin,org_key_owner,org_version,org_ciphertext,request_digest,dispatch_lease,dispatch_until)
 select org_id,allocation_id,allocation_id,provider,deployment_id::uuid,engine_id::uuid,instance_generation,resource_role,created_at,
 fence,${route_version},'org',org_id,cleanup_credential_ref,${org_ciphertext},${randomBytes(32)},gen_random_uuid(),now()+interval '1 hour'
 from capybara.device_provider_allocations where allocation_id=${allocation_id}`.execute(db.db);
  const intent = await db
    .updateTable("device_create_intents")
    .set({ engine_resource_id, phase: "identified" })
    .where("allocation_id", "=", allocation_id)
    .returningAll()
    .executeTakeFirstOrThrow();
  return { intent, plain, target: { ...engine, engine_resource_id } };
}

it("locks terminal authority, rolls back transfer and keeps each escrow usable after deleting both earlier keys", () =>
  asPlatform("test escrow", async () => {
    const { db, keys, txHost, rotated } = setup();
    const route_version = randomUUID();
    await sql`insert into capybara.orgs(id,slug,name) values ('cleanup','cleanup','Cleanup')`.execute(
      db.db,
    );
    await db
      .insertInto("device_cleanup_routes")
      .values({
        ...engine,
        route_version,
        credential_origin: "org",
        endpoint_digest: randomBytes(32),
      })
      .execute();
    const a = await snapshot(route_version),
      b = await snapshot(route_version);
    expect(await keys.orgCredential(a.intent)).toEqual(a.plain);
    await expect(
      keys.orgCredential({ ...a.intent, org_ciphertext: b.intent.org_ciphertext }),
    ).rejects.toThrow(unavailable);
    await expect(
      keys.orgCredential({ ...a.intent, org_version: b.intent.org_version }),
    ).rejects.toThrow(unavailable);
    await expect(keys.orgCredential({ ...a.intent, org_key_owner: "other" })).rejects.toThrow(
      unavailable,
    );
    await expect(txHost.run(() => keys.reseal(a.intent))).rejects.toThrow(unavailable);
    await sql`update capybara.orgs set deleted_at=now() where id='cleanup'`.execute(db.db);
    await db.insertInto("device_erasure_passes").values({ org_id: "cleanup" }).execute();
    await expect(txHost.run(() => keys.reseal(a.intent))).rejects.toThrow(unavailable);
    await db
      .updateTable("device_erasure_passes")
      .set({ phase: "staging" })
      .where("org_id", "=", "cleanup")
      .execute();
    await expect(keys.reseal(a.intent)).rejects.toThrow();
    await expect(
      txHost.run(() =>
        keys.reseal({ ...a.intent, engine_resource_id: b.target.engine_resource_id }),
      ),
    ).rejects.toThrow(unavailable);
    const stage = async () => {
      for (const { intent, target } of [a, b]) {
        const key = await keys.register(target);
        const escrow = await keys.reseal(intent);
        await db
          .insertInto("device_cleanup_resources")
          .values({ ...key, ...target })
          .execute();
        await db
          .insertInto("device_cleanup_recovery")
          .values({
            ...key,
            ...escrow,
            credential_origin: "org",
            route_version,
            fence: intent.fence,
          })
          .execute();
      }
      await db
        .updateTable("device_provider_allocations")
        .set({ state: "retired" })
        .where("org_id", "=", "cleanup")
        .execute();
      await db
        .updateTable("device_create_intents")
        .set({ phase: "transferred" })
        .where("org_id", "=", "cleanup")
        .execute();
      await db.deleteFrom("device_create_intents").where("org_id", "=", "cleanup").execute();
      await db.deleteFrom("org_data_keys").where("org_id", "=", "cleanup").execute();
    };
    await expect(
      txHost.run(async () => {
        await stage();
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await db.selectFrom("device_cleanup_recovery").selectAll().execute()).toEqual([]);
    expect(await keys.orgCredential(a.intent)).toEqual(a.plain);
    await txHost.run(stage);
    await expect(keys.orgCredential(a.intent)).rejects.toThrow(unavailable);
    await expect(
      rewrapToCurrentMasterKey(handlesFor(pool), createKeyring(fresh, [])),
    ).rejects.toThrow("missing master key for device cleanup");
    await rewrapToCurrentMasterKey(handlesFor(pool), rotation, { batchSize: 1 });
    const work = (id: string) =>
      db
        .selectFrom("device_cleanup_resources")
        .innerJoin("device_cleanup_recovery", (j) =>
          j
            .onRef(
              "device_cleanup_resources.key_version",
              "=",
              "device_cleanup_recovery.key_version",
            )
            .onRef("device_cleanup_resources.digest", "=", "device_cleanup_recovery.digest"),
        )
        .selectAll()
        .where("engine_resource_id", "=", id)
        .executeTakeFirstOrThrow();
    const first = await work(a.target.engine_resource_id),
      second = await work(b.target.engine_resource_id);
    expect(await rotated.credential(first)).toEqual(a.plain);
    expect(await rotated.credential(second)).toEqual(b.plain);
    await expect(rotated.credential({ ...first, ciphertext: second.ciphertext })).rejects.toThrow(
      unavailable,
    );
    await expect(
      rotated.credential({ ...first, engine_resource_id: second.engine_resource_id }),
    ).rejects.toThrow(unavailable);
  }));

it("pins the exact deployment version and authenticates lookup scope including microseconds", () =>
  asPlatform("test lookup", async () => {
    const { db, txHost, rotated } = setup();
    const keys = new CloudKeys(db, createKeyring(old, [fresh]), txHost);
    const route_version = randomUUID(),
      platform_version = randomUUID(),
      plain = randomBytes(32);
    await db
      .insertInto("device_cleanup_routes")
      .values({
        ...engine,
        route_version,
        credential_origin: "platform",
        endpoint_digest: randomBytes(32),
      })
      .execute();
    const insert = async (version_id: string, bytes: Buffer) => {
      const wrapped = keys.sealPlatform(route_version, version_id, bytes);
      await db
        .insertInto("device_cleanup_credentials")
        .values({ version_id, route_version, ...wrapped })
        .execute();
      return wrapped;
    };
    await insert(platform_version, plain);
    const later = await insert(randomUUID(), randomBytes(32));
    const lookup = {
      ...engine,
      allocation_id: randomUUID(),
      instance_generation: randomUUID(),
      resource_role: "instance",
      created_at_exact: "1700000000.123456",
      route_version,
      platform_version,
      credential_origin: "platform",
      fence: "9",
    } as const;
    const key = await txHost.run(() => keys.register(lookup));
    const work = { ...lookup, ...key };
    expect(await keys.credential(work)).toEqual(plain);
    for (const change of [
      { created_at_exact: "1700000000.123457" },
      { route_version: randomUUID() },
      { platform_version: randomUUID() },
      { fence: "10" },
      { allocation_id: randomUUID() },
    ]) {
      await expect(keys.credential({ ...work, ...change })).rejects.toThrow(unavailable);
    }
    await rewrapToCurrentMasterKey(handlesFor(pool), rotation);
    expect(await rotated.credential(work)).toEqual(plain);
    await db
      .updateTable("device_cleanup_credentials")
      .set(later)
      .where("version_id", "=", platform_version)
      .execute();
    await expect(keys.credential(work)).rejects.toThrow(unavailable);
    await expect(rewrapToCurrentMasterKey(handlesFor(pool), rotation)).rejects.toThrow(
      "cannot unwrap device cleanup material",
    );
    await db
      .deleteFrom("device_cleanup_credentials")
      .where("version_id", "=", platform_version)
      .execute();
    await expect(rotated.credential(work)).rejects.toThrow(unavailable);
  }));
