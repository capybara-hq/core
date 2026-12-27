import { randomUUID } from "node:crypto";
import {
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  DIAL_IN_KEY_PREFIX,
  decodeLocalObservationMachineFrame,
  encodeLocalObservationMachineFrame,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  readObservationService,
  revalidateObservationService,
} from "../../src/dial-in/observation-authority.js";
import { fullAccessKey } from "../../src/extensions/execution-realm.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { localLaunch } from "../conversations/action-fixture.js";
import { hostCeiling } from "../device-access/host-fixture.js";
import { replicaStatusFor } from "../helpers/extensions.js";
import {
  createOrg,
  enableExtensions,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

let pg: TestContainer, redis: TestContainer;
let a: TestKernel, b: TestKernel;
let db: KernelDb, reader: KernelDb;
let orgId: string, accountId: string;
const plugin = "local-agents";
const provider = "device-local";
const hostKey = `${DEVICE_HOST_KEY_PREFIX}agents`;
const accessKey = `${DEVICE_ACCESS_KEY_PREFIX}agents`;
const keys = [hostKey, accessKey, fullAccessKey("device")];
const sha256 = "a".repeat(64);
const sha512 = "b".repeat(128);
const version = "1.0.0";
const dialKey = DIAL_IN_KEY_PREFIX + DEVICE_DIAL_IN_PROTOCOL;

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const config = runConfig(
    { pg: pg.url, redis: redis.url },
    { roles: ["api"], db: { rls: "enforce" } },
  );
  a = await startKernel(config);
  b = await startKernel(config);
  db = a.app.get(KernelDb);
  reader = b.app.get(KernelDb);
  accountId = (
    await a.app
      .get(AccountsService)
      .createLocal({ login: "owner", displayName: "Owner", password: PW })
  ).id;
  orgId = await createOrg(await session(a, "owner"));
  await enableExtensions(db.pool, orgId, plugin, provider);
  await withOrgScope(orgId, async () => {
    await install(plugin, sha256, sha512, keys);
    await install(provider, "c".repeat(64), "d".repeat(128), [
      dialKey,
      "provides:device-provider@2",
    ]);
  });
});

async function install(plugin: string, sha256: string, sha512: string, keys: string[]) {
  await db
    .insertInto("extension_packages")
    .values({
      name: plugin,
      sha256,
      sha512,
      version,
      package_name: `@test/${plugin}`,
      size: 1,
      section: "{}",
      blob_store: "pg",
      source: "file",
      source_ref: "test",
    })
    .execute();
  await db
    .insertInto("extension_revision_grants")
    .values({
      plugin,
      version,
      sha512,
      generation: 1,
      keys: JSON.stringify(keys),
      purposes: JSON.stringify(keys.map((key) => ({ key, zh: "测试", en: "Fixture" }))),
      purposes_digest: "0".repeat(64),
      realms: JSON.stringify(keys.includes(hostKey) ? { device: [hostKey] } : {}),
      review_hash: "fixture",
      approval_scope: "all",
      source: "review",
      authority: "super_admin",
      publisher_evidence: "none",
      approved_by: null,
    })
    .execute();
  await db
    .insertInto("extension_installs")
    .values({
      name: plugin,
      sha256,
      version,
      source: "file",
      desired_state: "enabled",
      approved_version: version,
      approved_sha512: sha512,
      approved_generation: 1,
    })
    .execute();
}

afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
  await Promise.all([pg?.stop(), redis?.stop()]);
});

async function fixture() {
  const {
    who: { deviceId },
    machineId,
    placement_id: placementId,
  } = await localLaunch(db, orgId, accountId);
  await db.updateTable("devices").where("id", "=", deviceId).set({ provider }).execute();
  await db
    .updateTable("device_instances")
    .where("device_id", "=", deviceId)
    .set({ provider })
    .execute();
  const placement = () =>
    db.updateTable("device_service_placements").where("placement_id", "=", placementId);
  const { digest } = await db
    .selectFrom("device_service_placements")
    .select("digest")
    .where("placement_id", "=", placementId)
    .executeTakeFirstOrThrow();
  const plan = (caller: object) =>
    JSON.stringify({
      caller: { extension: plugin, services: ["agents"], hostServices: ["agents"], ...caller },
      digest,
      service: "local-agents.agents",
    });
  await placement()
    .set({ spec: plan({ sha256 }) })
    .execute();
  const identity = { accountId, orgId, deviceId, machineId };
  const frame = decodeLocalObservationMachineFrame(
    encodeLocalObservationMachineFrame(
      {
        type: "register",
        generation: 1,
        incarnation: randomUUID(),
        placementId,
        digest,
      },
      1024,
    ),
    1024,
  );
  if (frame.type !== "register") throw Error("Wrong frame");
  const service = {
    ...identity,
    epoch: hostCeiling.epoch,
    instanceId: deviceId,
    placementId,
    digest,
  };
  expect(await readObservationService(reader, identity, frame)).toEqual(service);
  return {
    deviceId,
    machineId,
    identity,
    frame,
    service,
    placement,
    plan,
    recheck: () => revalidateObservationService(reader, service),
  };
}

it("accepts only a canonical registration on the authenticated owner and device", () =>
  withOrgScope(orgId, async () => {
    const { identity, frame, service, recheck } = await fixture();
    expect(await recheck()).toEqual(service);
    for (const field of Object.keys(identity))
      expect(
        await readObservationService(reader, { ...identity, [field]: randomUUID() }, frame),
      ).toBeUndefined();
    expect(await withOrgScope(randomUUID(), () => recheck())).toBeUndefined();
    expect(
      await readObservationService(reader, identity, { ...frame, placementId: randomUUID() }),
    ).toBeUndefined();
    for (const digest of [
      frame.digest.slice(7),
      frame.digest.toUpperCase(),
      `sha256:${"c".repeat(64)}`,
    ])
      expect(await readObservationService(reader, identity, { ...frame, digest })).toBeUndefined();
    for (const field of ["instanceId", "epoch"])
      expect(
        await revalidateObservationService(reader, { ...service, [field]: randomUUID() }),
      ).toBeUndefined();
  }));

it("waits for the committed start even if the process already advertised its digest", () =>
  withOrgScope(orgId, async () => {
    const { placement, deviceId, identity, frame, service } = await fixture();
    const host = () => db.updateTable("device_host_services").where("device_id", "=", deviceId);
    await placement().set({ status: "installing" }).execute();
    await host().set({ digest: null, started_at: null }).execute();
    const read = () => readObservationService(reader, identity, frame);
    expect(await read()).toBeUndefined();
    await host().set({ digest: frame.digest, started_at: new Date() }).execute();
    expect(await read()).toBeUndefined();
    await placement().set({ status: "ready" }).execute();
    expect(await read()).toEqual(service);
    await host().set({ digest: null, started_at: null }).execute();
    expect(await read()).toBeUndefined();
  }));

it("drops a replaced placement, owed stop and retiring host on the next replica read", () =>
  withOrgScope(orgId, async () => {
    const { placement, deviceId, recheck, service } = await fixture();
    const host = () => db.updateTable("device_host_services").where("device_id", "=", deviceId);
    await placement().set({ status: "sealed" }).execute();
    expect(await recheck()).toEqual(service);
    await placement().set({ status: "retiring" }).execute();
    expect(await recheck()).toBeUndefined();
    await placement().set({ status: "ready" }).execute();
    await host().set({ stop_owed_at: new Date() }).execute();
    expect(await recheck()).toBeUndefined();
    await host().set({ stop_owed_at: null, placement_id: randomUUID() }).execute();
    expect(await recheck()).toBeUndefined();
  }));

it("withdraws on a stale ceiling, revoked service approval or changed enrollment", () =>
  withOrgScope(orgId, async () => {
    const { deviceId, machineId, recheck } = await fixture();
    const machine = () => db.updateTable("device_machines").where("id", "=", machineId);
    await machine()
      .set({ consent_revision: hostCeiling.revision + 1 })
      .execute();
    expect(await recheck()).toBeUndefined();
    await machine().set({ consent_revision: hostCeiling.revision }).execute();
    const service = () =>
      db
        .updateTable("device_owner_consents")
        .where("device_id", "=", deviceId)
        .where("kind", "=", "service");
    await service().set({ revoked_at: new Date(), revoked_reason: "withdrawn" }).execute();
    expect(await recheck()).toBeUndefined();
    await service().set({ revoked_at: null, revoked_reason: null }).execute();
    await machine().set({ revoked_at: new Date() }).execute();
    expect(await recheck()).toBeUndefined();
  }));

it("rejects a different package, missing realm, disabled service key and disabled provider", () =>
  withOrgScope(orgId, async () => {
    const { placement, plan, recheck, service } = await fixture();
    await placement()
      .set({ spec: plan({ sha256: "c".repeat(64) }) })
      .execute();
    expect(await recheck()).toBeUndefined();
    await placement()
      .set({ spec: plan({ sha256 }) })
      .execute();
    const grant = () => db.updateTable("extension_revision_grants").where("plugin", "=", plugin);
    const toggle = () =>
      db
        .updateTable("component_org_switches")
        .where("org_id", "=", orgId)
        .where("component_id", "=", provider);
    try {
      for (const key of keys) {
        await grant()
          .set({ state: "partially_revoked", disabled_keys: JSON.stringify([key]) })
          .execute();
        expect(await recheck()).toBeUndefined();
      }
      await grant().set({ state: "approved", disabled_keys: "[]" }).execute();
      expect(await recheck()).toEqual(service);
      await toggle().set({ enabled: false }).execute();
      expect(await recheck()).toBeUndefined();
    } finally {
      await grant().set({ state: "approved", disabled_keys: "[]" }).execute();
      await toggle().set({ enabled: true }).execute();
    }
  }));

it("requires an active dial-in provider and a running instance", () =>
  withOrgScope(orgId, async () => {
    const { deviceId, recheck, service } = await fixture();
    const providerGrant = () =>
      db.updateTable("extension_revision_grants").where("plugin", "=", provider);
    try {
      await providerGrant()
        .set({ state: "partially_revoked", disabled_keys: JSON.stringify([dialKey]) })
        .execute();
      expect(await recheck()).toBeUndefined();
    } finally {
      await providerGrant().set({ state: "approved", disabled_keys: "[]" }).execute();
    }
    expect(await recheck()).toEqual(service);
    await db
      .updateTable("device_instances")
      .where("device_id", "=", deviceId)
      .set({ status: "suspended" })
      .execute();
    expect(await recheck()).toBeUndefined();
  }));

it("requires the config-declared revision's exact live serving digest", () =>
  withOrgScope(orgId, async () => {
    const { placement, plan, recheck, service } = await fixture();
    const replicaId = randomUUID();
    const status = replicaStatusFor(db.pool, replicaId);
    const write = (servingSha512: string) =>
      status.write({
        plugin,
        version,
        sha256: null,
        source: "config",
        state: "loaded",
        reason: null,
        detail: null,
        servingSha512,
      });
    await placement()
      .set({ spec: plan({ revision: { version, sha512 } }) })
      .execute();
    expect(await recheck()).toBeUndefined();
    const installed = await db
      .deleteFrom("extension_installs")
      .where("name", "=", plugin)
      .returningAll()
      .executeTakeFirstOrThrow();
    try {
      await write("e".repeat(128));
      expect(await recheck()).toBeUndefined();
      await write(sha512);
      expect(await recheck()).toEqual(service);
      await db
        .updateTable("extension_replica_status")
        .where("replica_id", "=", replicaId)
        .set({ heartbeat_at: new Date(0) })
        .execute();
      expect(await recheck()).toBeUndefined();
    } finally {
      await db.deleteFrom("extension_replica_status").where("replica_id", "=", replicaId).execute();
      await db.insertInto("extension_installs").values(installed).execute();
    }
  }));
