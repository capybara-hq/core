import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DeviceAccess } from "../../src/devices/access.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import type { DeviceProviderSelection } from "../../src/devices/device-provider-selection.js";
import {
  type DeviceList,
  DevicesService,
  type DeviceView,
} from "../../src/devices/devices.service.js";
import { deviceLeaseKey, deviceTransportKey } from "../../src/dial-in/keys.js";
import { AccountDeviceCleanup } from "../../src/erasure/device-cleanup.js";
import { eraseOrgBatch } from "../../src/erasure/org-batches.js";
import type { ApiError } from "../../src/errors.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { REDIS } from "../../src/infra/tokens.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { bootstrapFixture, fakeDialInPkg } from "../helpers/plugin-packages.js";
import {
  createOrgWithProviders,
  enableExtensions,
  observeFixtureGrants,
  PW,
  type Req,
  runConfig,
  session,
  setFixtureExtensionEnabled,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";
import { TEST_HOLDER_CONNECTION, TEST_HOLDER_TOKEN } from "../helpers/test-holder.js";

/**
 * Who may use a device ({@link DeviceAccess}: the owner, while the device's own provider is on in
 * its org) and the default device ({@link DevicesService.ensureDefault}: never demoted), on a
 * kernel with the fake device provider on in the org as its default provider, and the
 * `fake-dial-in` fixture provider on beside it for dial-in devices.
 */

/** The dial-in fixture provider (`permissions.dialIn`), loaded as a bootstrap plugin. */
const DIAL_IN = "fake-dial-in";

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${name}/index.ts`, import.meta.url));

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let root: string;
let bootstrap: Awaited<ReturnType<typeof bootstrapFixture>>;
let ownerId: string;
let owner: Req;
let orgId: string;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  root = await mkdtemp(join(tmpdir(), "cap-device-access-"));
  bootstrap = await bootstrapFixture([{ bytes: await fakeDialInPkg(), required: false }]);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api"],
        extensions: [fixture("device-fake")],
        extensionConfig: { "device-fake": { root } },
      },
    ),
    { bootstrap: { dir: bootstrap.dir }, bootstrapManifest: bootstrap.manifest },
  );
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await enableExtensions(raw, orgId, DIAL_IN);
  await observeFixtureGrants(k);
  await waitFor(async () => k.app.get(DeviceProviders).forDevice(DIAL_IN) ?? null);
  // two providers are loaded: device-fake stays the org's default
  await sql`UPDATE capybara.orgs SET settings = COALESCE(settings, '{}'::jsonb)
      || jsonb_build_object('deviceDefaultProvider', 'device-fake')
    WHERE id = ${orgId}`.execute(raw);
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await bootstrap?.cleanup();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (root) await rm(root, { recursive: true, force: true });
});

const setEnabled = (plugin: string, enabled: boolean) =>
  setFixtureExtensionEnabled(k, raw, orgId, plugin, enabled);

/** A member of the org with a fresh login. */
async function newMember(prefix: string): Promise<{ id: string; req: Req }> {
  const login = `${prefix}-${randomUUID().slice(0, 8)}`;
  const id = (await accountsFor(db).createLocal({ login, password: PW, displayName: login })).id;
  await testMembers(db).add(orgId, id, "member", ownerId);
  return { id, req: await session(k, login) };
}

/** A DeviceProviderSelection stub: `on` lists the providers on in every org. */
const selectionOf = (
  on: string[],
  defaultProvider?: string,
  paused = false,
): Pick<DeviceProviderSelection, "provisioningFor" | "isOnInOrg" | "defaultFor"> => {
  const entry = (plugin: string) => {
    const provider = k.app.get(DeviceProviders).forDevice(plugin);
    if (!provider) throw new Error(`Missing fixture provider ${plugin}`);
    return provider;
  };
  return {
    provisioningFor: async () => on.map((plugin) => ({ entry: entry(plugin), paused })),
    isOnInOrg: async (_org, plugin) => on.includes(plugin),
    defaultFor: async () =>
      defaultProvider !== undefined && on.includes(defaultProvider)
        ? entry(defaultProvider)
        : undefined,
  };
};

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => (e as ApiError).code,
  );

describe("device access", () => {
  it("retires an unused former member's device and requires provider verification by name", async () => {
    const me = await newMember("erase");
    const devices = k.app.get(DevicesService);
    const deviceId = await withOrgScope(orgId, () => devices.ensureDefault(orgId, me.id));
    if (!deviceId) throw new Error("expected default device");
    await sql`DELETE FROM capybara.memberships WHERE org_id=${orgId} AND account_id=${me.id}`.execute(
      raw,
    );
    await sql`UPDATE capybara.accounts SET erasure_requested=true,status='disabled' WHERE id=${me.id}`.execute(
      raw,
    );
    const tx = k.app.get(TransactionHost);
    const cleanup = new AccountDeviceCleanup(k.app.get(KernelDb), tx, devices);
    const batch = () => withOrgScope(orgId, () => tx.run(() => cleanup.batch(orgId, me.id)));
    expect(await batch()).toEqual({ done: false });
    expect(
      await db
        .selectFrom("devices")
        .select("deleted_at")
        .where("id", "=", deviceId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ deleted_at: expect.any(Date) });
    expect(await batch()).toEqual({ done: false });
    expect(await batch()).toMatchObject({ blocked: "device-destruction-unverified" });
    await withOrgScope(orgId, () => k.app.get(SandboxService).destroyDevice(deviceId));
    expect(
      await db
        .selectFrom("devices")
        .select("files_destroyed_at")
        .where("id", "=", deviceId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ files_destroyed_at: expect.any(Date) });
    let pass = await batch();
    for (let n = 0; n < 12 && !pass.done && !pass.blocked; n++) pass = await batch();
    expect(pass).toEqual({ done: true });
  });

  it("erases the owner's device with its remembered private hosts (revoked ones too); a foreign granted_by blocks it", async () => {
    const me = await newMember("erase-hosts");
    const devices = k.app.get(DevicesService);
    const deviceId = await withOrgScope(orgId, () => devices.ensureDefault(orgId, me.id));
    if (!deviceId) throw new Error("expected default device");
    // the owner's own rows, as DevicePrivateHosts writes them: one live, one revoked
    await sql`INSERT INTO capybara.device_private_hosts(id,org_id,device_id,host,granted_by,revoked_at)
      VALUES (${randomUUID()},${orgId},${deviceId},'db.corp:5432',${me.id},NULL),
             (${randomUUID()},${orgId},${deviceId},'10.0.0.7',${me.id},now())`.execute(raw);
    // a row naming another account: the remember path refuses to write it (the owner check is in
    // its insert), and erasure treats it as a foreign reference
    const foreign = randomUUID();
    await sql`INSERT INTO capybara.device_private_hosts(id,org_id,device_id,host,granted_by)
      VALUES (${foreign},${orgId},${deviceId},'10.0.0.8',${ownerId})`.execute(raw);
    await sql`DELETE FROM capybara.memberships WHERE org_id=${orgId} AND account_id=${me.id}`.execute(
      raw,
    );
    await sql`UPDATE capybara.accounts SET erasure_requested=true,status='disabled' WHERE id=${me.id}`.execute(
      raw,
    );
    const tx = k.app.get(TransactionHost);
    const cleanup = new AccountDeviceCleanup(k.app.get(KernelDb), tx, devices);
    const batch = () => withOrgScope(orgId, () => tx.run(() => cleanup.batch(orgId, me.id)));
    expect(await batch()).toMatchObject({ blocked: "personal-device-dependency" });
    // without the foreign row the owner's own rows go with the device
    await sql`DELETE FROM capybara.device_private_hosts WHERE id=${foreign}`.execute(raw);
    expect(await batch()).toEqual({ done: false });
    expect(await batch()).toEqual({ done: false });
    await withOrgScope(orgId, () => k.app.get(SandboxService).destroyDevice(deviceId));
    let pass = await batch();
    for (let n = 0; n < 16 && !pass.done && !pass.blocked; n++) pass = await batch();
    expect(pass).toEqual({ done: true });
    expect(
      await db
        .selectFrom("device_private_hosts")
        .select("id")
        .where("device_id", "=", deviceId)
        .execute(),
    ).toEqual([]);
  });

  it("revokes only the erased person's historical machine binding on a surviving device", async () => {
    const me = await newMember("old-machine");
    const survivor = await withOrgScope(orgId, () =>
      k.app.get(DevicesService).ensureDefault(orgId, ownerId),
    );
    if (!survivor) throw new Error("expected surviving device");
    const machine = randomUUID();
    await sql`INSERT INTO capybara.device_machines(id,org_id,device_id,account_id,credential_hash,name,os,arch)
      VALUES(${machine},${orgId},${survivor},${me.id},${machine},'old','linux','arm')`.execute(raw);
    await sql`UPDATE capybara.accounts SET erasure_requested=true,status='disabled' WHERE id=${me.id}`.execute(
      raw,
    );
    const tx = k.app.get(TransactionHost);
    const cleanup = new AccountDeviceCleanup(k.app.get(KernelDb), tx, k.app.get(DevicesService));
    const batch = () => withOrgScope(orgId, () => tx.run(() => cleanup.batch(orgId, me.id)));
    expect(await batch()).toEqual({ done: false });
    expect(
      await db
        .selectFrom("device_machines")
        .select("revoked_at")
        .where("id", "=", machine)
        .executeTakeFirstOrThrow(),
    ).toEqual({ revoked_at: expect.any(Date) });
    expect(await batch()).toEqual({ done: false });
    expect(await batch()).toEqual({ done: true });
    expect(
      await db
        .selectFrom("devices")
        .select("deleted_at")
        .where("id", "=", survivor)
        .executeTakeFirstOrThrow(),
    ).toEqual({ deleted_at: null });
  });

  it("reconciles an org tombstone with no instance row using its bound provider", async () => {
    const org = randomUUID(),
      device = randomUUID();
    await sql`INSERT INTO capybara.orgs(id,name,slug,deleted_at) VALUES (${org},'Gone',${org},now())`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider)
      VALUES(${device},${org},'personal',${ownerId},'device-fake')`.execute(raw);
    const tx = k.app.get(TransactionHost);
    const cleanup = new AccountDeviceCleanup(k.app.get(KernelDb), tx, k.app.get(DevicesService));
    const batch = () =>
      withOrgScope(org, () =>
        tx.run(() => cleanup.verifyOrgBatch(org, { step: async () => undefined })),
      );
    expect(await batch()).toEqual({ done: false });
    expect(await batch()).toMatchObject({ blocked: "device-destruction-unverified" });
    const rows = () =>
      withOrgScope(org, () => tx.run(() => eraseOrgBatch(k.app.get(KernelDb).db, org, "rows")));
    expect(await rows()).toMatchObject({ blocked: "device-destruction-unverified" });
    await withOrgScope(org, () => k.app.get(SandboxService).destroyDevice(device));
    expect(await batch()).toEqual({ done: true });
    // The fixture dispatched this exact queued destruction above.
    await sql`DELETE FROM capybara.outbox WHERE org_id=${org} AND job_id=${`device-destroy-${device}`}`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.device_projects(device_id,name,path) SELECT ${device},'project-'||n,'/project/'||n FROM generate_series(1,129) AS n`.execute(
      raw,
    );
    let result = await rows();
    const pages = [];
    for (let pass = 0; pass < 16 && result.removed > 0; pass++) {
      pages.push(result.removed);
      result = await rows();
    }
    expect(result).toEqual({ removed: 0 });
    expect(pages).toContain(128);
    expect(
      await db.selectFrom("devices").select("id").where("id", "=", device).executeTakeFirst(),
    ).toBeUndefined();
    expect(
      await db
        .selectFrom("device_projects")
        .select("name")
        .where("device_id", "=", device)
        .execute(),
    ).toEqual([]);
  });

  it("ensureDefault is idempotent under concurrency", async () => {
    const service = k.app.get(DevicesService);
    const ids = await Promise.all(
      Array.from({ length: 10 }, () =>
        withOrgScope(orgId, () => service.ensureDefault(orgId, ownerId)),
      ),
    );
    expect(new Set(ids).size).toBe(1);
    const rows = await db
      .selectFrom("devices")
      .select(["id", "name", "provider"])
      .where("org_id", "=", orgId)
      .where("owner_account_id", "=", ownerId)
      .where("is_default", "=", true)
      .execute();
    expect(rows).toEqual([{ id: ids[0], name: null, provider: "device-fake" }]);
    // a deleted default is replaced by a new one
    await sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${ids[0]}`.execute(raw);
    const next = await withOrgScope(orgId, () => service.ensureDefault(orgId, ownerId));
    expect(next).not.toBe(ids[0]);
  });

  it("ensureDefault makes no default for someone who is not a member (any more)", async () => {
    const service = k.app.get(DevicesService);
    const left = (
      await accountsFor(db).createLocal({
        login: `left-${randomUUID().slice(0, 8)}`,
        password: PW,
        displayName: "L",
      })
    ).id;
    expect(await codeOf(withOrgScope(orgId, () => service.ensureDefault(orgId, left)))).toBe(
      "org.not_found",
    );
    const rows = await db
      .selectFrom("devices")
      .select("id")
      .where("owner_account_id", "=", left)
      .execute();
    expect(rows).toEqual([]);
  });

  it("usable only by the owner in the device's org", async () => {
    const access = k.app.get(DeviceAccess);
    const id = (await withOrgScope(orgId, () =>
      k.app.get(DevicesService).ensureDefault(orgId, ownerId),
    )) as string;
    expect(await withOrgScope(orgId, () => access.usable(orgId, ownerId, id))).toEqual({
      id,
      provider: "device-fake",
    });
    expect(await codeOf(withOrgScope(orgId, () => access.usable(orgId, randomUUID(), id)))).toBe(
      "device.not_found",
    );
    const otherOrgId = randomUUID();
    expect(
      await codeOf(withOrgScope(otherOrgId, () => access.usable(otherOrgId, ownerId, id))),
    ).toBe("device.not_found");
    expect(
      await codeOf(withOrgScope(orgId, () => access.usable(orgId, ownerId, randomUUID()))),
    ).toBe("device.not_found");
    await sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${id}`.execute(raw);
    expect(await codeOf(withOrgScope(orgId, () => access.usable(orgId, ownerId, id)))).toBe(
      "device.not_found",
    );
  });

  it("ensureDefault never demotes: a default whose provider is off stays the default", async () => {
    const access = k.app.get(DeviceAccess);
    const service = k.app.get(DevicesService);
    const me = await newMember("off");
    const id = (await withOrgScope(orgId, () => service.ensureDefault(orgId, me.id))) as string;
    await sql`INSERT INTO capybara.device_instances
        (device_id, org_id, provider, fs_handle, fs_status)
      VALUES (${id}, ${orgId}, 'device-fake', '{"id":"fs-off"}'::jsonb, 'ready')`.execute(raw);
    await setEnabled("device-fake", false);
    try {
      const err = await withOrgScope(orgId, () => access.usable(orgId, me.id, id)).catch(
        (e: unknown) => e as ApiError,
      );
      expect(err).toMatchObject({
        code: "device.unavailable",
        status: 503,
        message:
          "This device's provider device-fake is off in this organization or not installed; its files are kept, and the device works again once an org admin switches the provider back on",
      });
      // the default stays the default (never demoted or replaced), shown unavailable
      expect(await withOrgScope(orgId, () => service.ensureDefault(orgId, me.id))).toBe(id);
      const res = await me.req({ method: "GET", url: `/api/v1/orgs/${orgId}/devices` });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as { items: DeviceView[]; defaultId: string };
      expect(body.defaultId).toBe(id);
      expect(body.items).toHaveLength(1);
      expect(body.items[0]).toMatchObject({
        id,
        isDefault: true,
        provider: { id: "device-fake", declarations: { owner: false } },
        available: false,
      });
      expect(body.items[0]).not.toHaveProperty("demotedFrom");
      const reset = await me.req({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/devices/${id}/files/reset`,
      });
      expect(reset.statusCode).toBe(503);
      expect((reset.json() as { error: { code: string } }).error.code).toBe("device.unavailable");
      // its files and instance row are kept as they were
      const kept = await db
        .selectFrom("device_instances")
        .select(["provider", "fs_status"])
        .where("device_id", "=", id)
        .executeTakeFirstOrThrow();
      expect(kept).toEqual({ provider: "device-fake", fs_status: "ready" });
    } finally {
      await setEnabled("device-fake", true);
    }
    // switched back on: usable again, the same device
    expect(await withOrgScope(orgId, () => access.usable(orgId, me.id, id))).toEqual({
      id,
      provider: "device-fake",
    });
  });

  it("a device of a provider that is not installed is unavailable, never taken over by a loaded one", async () => {
    const access = k.app.get(DeviceAccess);
    const me = await newMember("gone");
    const id = (await withOrgScope(orgId, () =>
      k.app.get(DevicesService).ensureDefault(orgId, me.id),
    )) as string;
    // never used: still bound to its own provider, not moved to device-fake
    await sql`UPDATE capybara.devices SET provider = 'sandbox-old' WHERE id = ${id}`.execute(raw);
    const err = await withOrgScope(orgId, () => access.usable(orgId, me.id, id)).catch(
      (e: unknown) => e as ApiError,
    );
    expect(err).toMatchObject({ code: "device.unavailable", status: 503 });
    expect((err as ApiError).message).toContain("sandbox-old");
    expect(
      (await withOrgScope(orgId, () => k.app.get(DevicesService).get(orgId, me.id, id))).available,
    ).toBe(false);
    expect(
      await withOrgScope(orgId, () => k.app.get(DevicesService).ensureDefault(orgId, me.id)),
    ).toBe(id);
  });

  it("an instance row of another provider, or no provider, reads as unavailable", async () => {
    const access = k.app.get(DeviceAccess);
    const me = await newMember("odd");
    const id = (await withOrgScope(orgId, () =>
      k.app.get(DevicesService).ensureDefault(orgId, me.id),
    )) as string;
    await sql`INSERT INTO capybara.device_instances
        (device_id, org_id, provider, fs_handle, fs_status)
      VALUES (${id}, ${orgId}, 'sandbox-old', '{"id":"fs-old"}'::jsonb, 'ready')`.execute(raw);
    expect(await codeOf(withOrgScope(orgId, () => access.usable(orgId, me.id, id)))).toBe(
      "device.unavailable",
    );
    expect(
      (await withOrgScope(orgId, () => k.app.get(DevicesService).get(orgId, me.id, id))).available,
    ).toBe(false);
    await sql`DELETE FROM capybara.device_instances WHERE device_id = ${id}`.execute(raw);
    await sql`UPDATE capybara.devices SET provider = NULL WHERE id = ${id}`.execute(raw);
    const err = await withOrgScope(orgId, () => access.usable(orgId, me.id, id)).catch(
      (e: unknown) => e as ApiError,
    );
    expect(err).toMatchObject({
      code: "device.unavailable",
      message: "This device has no provider; delete it and create a new one",
    });
  });

  it("ensureDefault makes no default when defaultFor is undefined", async () => {
    const me = await newMember("nodef");
    await sql`UPDATE capybara.orgs SET settings = settings - 'deviceDefaultProvider'
      WHERE id = ${orgId}`.execute(raw);
    try {
      expect(
        await withOrgScope(orgId, () => k.app.get(DevicesService).ensureDefault(orgId, me.id)),
      ).toBeNull();
      const res = await me.req({ method: "GET", url: `/api/v1/orgs/${orgId}/devices` });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({
        items: [],
        defaultId: null,
        providers: [{ plugin: "device-fake" }, { plugin: DIAL_IN }],
        defaultProvider: null,
      });
      expect(
        await withOrgScope(orgId, () => k.app.get(ConversationDevices).forNew(orgId, me.id)),
      ).toBeNull();
    } finally {
      await sql`UPDATE capybara.orgs
        SET settings = settings || '{"deviceDefaultProvider":"device-fake"}'::jsonb
        WHERE id = ${orgId}`.execute(raw);
    }
  });
});

describe("dial-in devices", () => {
  /** A member of the org with a fresh login (their own devices only). */
  const member = () => newMember("dv");

  it("createDialIn on a dial-in provider records a device of it, counted against maxPersonal", async () => {
    const service = k.app.get(DevicesService);
    const me = await member();
    const { id } = await withOrgScope(orgId, () =>
      service.createDialIn(orgId, me.id, DIAL_IN, "laptop"),
    );
    const row = await db
      .selectFrom("devices")
      .select(["provider", "is_default", "name"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ provider: DIAL_IN, is_default: false, name: "laptop" });
    expect(
      await codeOf(
        withOrgScope(orgId, () => service.createDialIn(orgId, me.id, DIAL_IN, "LAPTOP")),
      ),
    ).toBe("device.name_taken");
    // device-fake is on in the org but takes no machines (no permissions.dialIn); unknown is none
    for (const provider of ["device-fake", "no-such-provider"]) {
      expect(
        await codeOf(
          withOrgScope(orgId, () => service.createDialIn(orgId, me.id, provider, "other")),
        ),
      ).toBe("device.provider_unavailable");
    }
    const max = k.app.get(KernelConfigService).get().devices.maxPersonal;
    for (let i = 1; i < max; i++)
      await withOrgScope(orgId, () => service.createDialIn(orgId, me.id, DIAL_IN, `m${i}`));
    expect(
      await codeOf(
        withOrgScope(orgId, () => service.createDialIn(orgId, me.id, DIAL_IN, "one-too-many")),
      ),
    ).toBe("device.limit_reached");
  });

  it("usable while its own provider is on, whatever other providers are on; never someone else's", async () => {
    const service = k.app.get(DevicesService);
    const access = k.app.get(DeviceAccess);
    const me = await member();
    const { id } = await withOrgScope(orgId, () =>
      service.createDialIn(orgId, me.id, DIAL_IN, "box"),
    );
    // an org where only device-fake is on
    const unserved = new DeviceAccess(k.app.get(KernelDb), selectionOf(["device-fake"]));
    const err = await withOrgScope(orgId, () => unserved.usable(orgId, me.id, id)).catch(
      (e: unknown) => e as ApiError,
    );
    expect(err).toMatchObject({ code: "device.unavailable" });
    expect((err as ApiError).message).toContain(DIAL_IN);
    // device-fake switched off in the org changes nothing for it
    await setEnabled("device-fake", false);
    try {
      expect(await withOrgScope(orgId, () => access.usable(orgId, me.id, id))).toEqual({
        id,
        provider: DIAL_IN,
      });
    } finally {
      await setEnabled("device-fake", true);
    }
    expect(await withOrgScope(orgId, () => access.usable(orgId, me.id, id))).toEqual({
      id,
      provider: DIAL_IN,
    });
    expect(await codeOf(withOrgScope(orgId, () => access.usable(orgId, ownerId, id)))).toBe(
      "device.not_found",
    );
  });

  it("list shows dialIn, online null for a provider without dial-in; a dial-in device's online and machine", async () => {
    const service = k.app.get(DevicesService);
    const me = await member();
    const { id } = await withOrgScope(orgId, () =>
      service.createDialIn(orgId, me.id, DIAL_IN, "workstation"),
    );
    const list = async () => {
      const res = await me.req({ method: "GET", url: `/api/v1/orgs/${orgId}/devices` });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as DeviceList;
    };
    let body = await list();
    expect(body.defaultProvider).toBe("device-fake");
    expect(body.items.find((e) => e.id === body.defaultId)).toMatchObject({
      dialIn: false,
      online: null,
      machine: null,
      available: true,
    });
    expect(body.items.find((e) => e.id === id)).toMatchObject({
      dialIn: true,
      provider: { id: DIAL_IN, declarations: { owner: true } },
      available: true,
      online: false,
      machine: null,
    });
    for (const item of body.items) {
      expect(item).not.toHaveProperty("source");
      expect(item).not.toHaveProperty("sessionIsolation");
      expect(item).not.toHaveProperty("ownerCeiling");
      expect(item).not.toHaveProperty("network");
    }
    const seen = new Date("2026-11-08T10:00:00.000Z");
    const machineId = randomUUID();
    await sql`INSERT INTO capybara.device_machines
        (id, org_id, device_id, account_id, credential_hash, name, os, arch, program_version,
         last_seen_at)
      VALUES (${machineId}, ${orgId}, ${id}, ${me.id}, 'h', 'grant-mbp', 'darwin', 'arm64', '0.1.0',
        ${seen})`.execute(raw);
    // a revoked machine of the same device is not shown
    await sql`INSERT INTO capybara.device_machines
        (org_id, device_id, account_id, credential_hash, name, os, arch, revoked_at)
      VALUES (${orgId}, ${id}, ${me.id}, 'h2', 'old', 'linux', 'x64', now())`.execute(raw);
    const redis = k.app.get<Redis>(REDIS);
    const transport = deviceTransportKey(id, TEST_HOLDER_TOKEN);
    await redis.set(deviceLeaseKey(id), TEST_HOLDER_TOKEN, "PX", 60_000);
    // The gateway claims its lease before publishing the negotiated transport at ready.
    expect((await list()).items.find((e) => e.id === id)?.online).toBe(false);
    await redis.set(transport, JSON.stringify(TEST_HOLDER_CONNECTION), "PX", 60_000);
    body = await list();
    expect(body.items.find((e) => e.id === id)).toMatchObject({
      online: true,
      machine: {
        id: machineId,
        name: "grant-mbp",
        os: "darwin",
        programVersion: "0.1.0",
        lastSeenAt: seen.toISOString(),
      },
    });
    expect(body.items.find((e) => e.id === id)?.machine).not.toHaveProperty("mode");
    await redis.del(transport, deviceLeaseKey(id));
    expect((await list()).items.find((e) => e.id === id)?.online).toBe(false);
  });

  it("a conversation bound to a dial-in device needs only its own provider on", async () => {
    const me = await member();
    const { id } = await withOrgScope(orgId, () =>
      k.app.get(DevicesService).createDialIn(orgId, me.id, DIAL_IN, "rig"),
    );
    const kdb = k.app.get(KernelDb);
    const ownOnly = selectionOf([DIAL_IN]);
    const access = new DeviceAccess(kdb, ownOnly);
    const real = k.app.get(DevicesService);
    const conversations = new ConversationDevices(
      kdb,
      k.app.get(TransactionHost),
      ownOnly,
      access,
      // no default provider: no default device can be made
      {
        ensureDefault: async () => null,
        modeLevel: real.modeLevel.bind(real),
        assertSelectedOnline: real.assertSelectedOnline.bind(real),
      },
      k.app.get(PermissionFacts),
      k.app.get(PermissionCeilingWrites),
    );
    const agentId = randomUUID();
    await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
      VALUES (${agentId}, ${orgId}, ${me.id}, 'org', 1)`.execute(raw);
    const bound = randomUUID();
    const unbound = randomUUID();
    await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id, device_id)
      VALUES (${bound}, ${orgId}, ${agentId}, ${me.id}, ${id}),
        (${unbound}, ${orgId}, ${agentId}, ${me.id}, NULL)`.execute(raw);
    expect(await withOrgScope(orgId, () => conversations.forTool(orgId, bound))).toBe(id);
    await sql`UPDATE capybara.conversations SET device_policy='selected' WHERE id=${bound}`.execute(
      raw,
    );
    const reason = () => withOrgScope(orgId, () => conversations.unusableReason(orgId, bound));
    expect(await reason()).toBe("offline");
    await sql`UPDATE capybara.conversations SET account_id=${ownerId} WHERE id=${bound}`.execute(
      raw,
    );
    expect(await reason()).toBe("no-access");
    await sql`UPDATE capybara.conversations SET account_id=${me.id} WHERE id=${bound}`.execute(raw);
    await sql`UPDATE capybara.conversations SET device_policy='none' WHERE id=${unbound}`.execute(
      raw,
    );
    expect(await withOrgScope(orgId, () => conversations.unusableReason(orgId, unbound))).toBe(
      "policy-none",
    );
    await sql`UPDATE capybara.conversations SET device_policy='auto' WHERE id=${unbound}`.execute(
      raw,
    );
    expect(await codeOf(withOrgScope(orgId, () => conversations.forTool(orgId, bound)))).toBe(
      "device.offline",
    );
    expect(
      (
        await sql<{
          device_id: string;
        }>`SELECT device_id FROM capybara.conversations WHERE id=${bound}`.execute(raw)
      ).rows,
    ).toEqual([{ device_id: id }]);
    expect(await codeOf(withOrgScope(orgId, () => conversations.forTool(orgId, unbound)))).toBe(
      "sandbox.unavailable",
    );
    expect(
      await withOrgScope(orgId, () => conversations.forNew(orgId, me.id, { deviceId: id })),
    ).toBe(id);
    expect(await withOrgScope(orgId, () => conversations.forNew(orgId, me.id))).toBeNull();
    // an IM default on the dial-in device still applies without the default provider
    await sql`INSERT INTO capybara.device_defaults (org_id, account_id, device_id)
      VALUES (${orgId}, ${me.id}, ${id})`.execute(raw);
    expect(await withOrgScope(orgId, () => conversations.forNew(orgId, me.id, { im: true }))).toBe(
      id,
    );
    expect(
      await codeOf(
        withOrgScope(orgId, () =>
          conversations.forNew(orgId, me.id, { devicePolicy: "selected", deviceId: id }),
        ),
      ),
    ).toBe("device.offline");
    await sql`UPDATE capybara.devices SET deleted_at = now() WHERE id = ${id}`.execute(raw);
    expect(await reason()).toBe("deleted");
    expect(await codeOf(withOrgScope(orgId, () => conversations.forTool(orgId, bound)))).toBe(
      "device.not_found",
    );
    expect(
      (
        await sql<{
          device_id: string;
        }>`SELECT device_id FROM capybara.conversations WHERE id=${bound}`.execute(raw)
      ).rows,
    ).toEqual([{ device_id: id }]);
  });

  it("usableNow: the listing gate follows the conversation's device (ruling R8)", async () => {
    const me = await member();
    const { id } = await withOrgScope(orgId, () =>
      k.app.get(DevicesService).createDialIn(orgId, me.id, DIAL_IN, "rig-2"),
    );
    const kdb = k.app.get(KernelDb);
    const make = (
      selection: ReturnType<typeof selectionOf>,
      devices: Pick<
        DevicesService,
        "assertSelectedOnline" | "ensureDefault" | "modeLevel"
      > = k.app.get(DevicesService),
    ) =>
      new ConversationDevices(
        kdb,
        k.app.get(TransactionHost),
        selection,
        new DeviceAccess(kdb, selection),
        devices,
        k.app.get(PermissionFacts),
        k.app.get(PermissionCeilingWrites),
      );
    const registered = make(selectionOf([DIAL_IN]));
    const unregistered = make(selectionOf([]));
    const paused = make(selectionOf([DIAL_IN], undefined, true), {
      ensureDefault: async () => null,
      modeLevel: k.app.get(DevicesService).modeLevel.bind(k.app.get(DevicesService)),
      assertSelectedOnline: k.app
        .get(DevicesService)
        .assertSelectedOnline.bind(k.app.get(DevicesService)),
    });
    const cloud = make(selectionOf([DIAL_IN, "device-fake"], "device-fake"));
    const agentId = randomUUID();
    await sql`INSERT INTO capybara.agents (id, org_id, owner_account_id, visibility, current_version)
      VALUES (${agentId}, ${orgId}, ${me.id}, 'org', 1)`.execute(raw);
    const [bound, unbound, imThread] = [randomUUID(), randomUUID(), randomUUID()];
    await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id, device_id)
      VALUES (${bound}, ${orgId}, ${agentId}, ${me.id}, ${id}),
        (${unbound}, ${orgId}, ${agentId}, ${me.id}, NULL),
        (${imThread}, ${orgId}, ${agentId}, ${me.id}, NULL)`.execute(raw);
    const connId = randomUUID();
    await sql`INSERT INTO capybara.channel_connections (id, org_id, plugin, name, agent_id, created_by)
      VALUES (${connId}, ${orgId}, 'fake-im', 'bot', ${agentId}, ${me.id})`.execute(raw);
    await sql`INSERT INTO capybara.channel_threads
        (id, connection_id, chat_id, thread_key, account_id, conversation_id)
      VALUES (${randomUUID()}, ${connId}, 'chat-1', 't1', ${me.id}, ${imThread})`.execute(raw);

    expect(await withOrgScope(orgId, () => registered.usableNow(orgId, bound))).toBe(true);
    expect(await withOrgScope(orgId, () => unregistered.usableNow(orgId, bound))).toBe(false);
    expect(await withOrgScope(orgId, () => registered.usableNow(orgId, unbound))).toBe(false);
    expect(await withOrgScope(orgId, () => paused.usableNow(orgId, bound))).toBe(true);
    expect(await withOrgScope(orgId, () => paused.unusableReason(orgId, unbound))).toBe(
      "provider-paused",
    );
    await expect(withOrgScope(orgId, () => paused.forTool(orgId, unbound))).rejects.toMatchObject({
      code: "sandbox.provider_paused",
      message: expect.stringContaining("platform has paused"),
    });
    // an unbound IM thread: its owner's IM default, when there is one
    await sql`DELETE FROM capybara.device_defaults
      WHERE org_id = ${orgId} AND account_id = ${me.id}`.execute(raw);
    expect(await withOrgScope(orgId, () => registered.usableNow(orgId, imThread))).toBe(false);
    await sql`INSERT INTO capybara.device_defaults (org_id, account_id, device_id)
      VALUES (${orgId}, ${me.id}, ${id})`.execute(raw);
    expect(await withOrgScope(orgId, () => registered.usableNow(orgId, imThread))).toBe(true);
    expect(await withOrgScope(orgId, () => registered.usableNow(orgId, unbound))).toBe(false);
    // another org's id reads as nothing; an unbound conversation with no default device counts
    // the default provider that would make it
    const otherOrgId = randomUUID();
    expect(await withOrgScope(otherOrgId, () => registered.usableNow(otherOrgId, bound))).toBe(
      false,
    );
    expect(await withOrgScope(orgId, () => cloud.usableNow(orgId, unbound))).toBe(true);
    // its existing default device counts, by its own provider
    const def = randomUUID();
    await sql`INSERT INTO capybara.devices
        (id, org_id, owner_kind, owner_account_id, name, is_default, provider)
      VALUES (${def}, ${orgId}, 'personal', ${me.id}, NULL, true, 'device-fake')`.execute(raw);
    expect(await withOrgScope(orgId, () => cloud.usableNow(orgId, unbound))).toBe(true);
    expect(
      await withOrgScope(orgId, () =>
        make(selectionOf([DIAL_IN], "device-fake")).usableNow(orgId, unbound),
      ),
    ).toBe(false);
    // without a conversation: any device provider on in the org
    expect(await withOrgScope(orgId, () => unregistered.usableNow(orgId))).toBe(false);
    expect(await withOrgScope(orgId, () => registered.usableNow(orgId))).toBe(true);
    expect(await withOrgScope(orgId, () => cloud.usableNow(orgId))).toBe(true);
  });
});
