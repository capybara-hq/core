import { randomUUID } from "node:crypto";
import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { accountsFor } from "../helpers/identity.js";
import {
  createOrg,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

/**
 * The mode and network the model is told (`DevicesService.modeLevel`, auto mode spec §4.2): a
 * local device's own mode, the network policy of an ownerless instance, and a
 * cloud device whose new limits wait for a file reset.
 */

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let devices: DevicesService;
let owner: Req;
let ownerId: string;
let orgId: string;
const modeLevel = (deviceId: string) =>
  withOrgScope(orgId, () => devices.modeLevel(orgId, deviceId));

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker"],
        devices: { network: { mode: "allowlist", hosts: ["*.example.com"] } },
      },
    ),
  );
  devices = k.app.get(DevicesService);
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  owner = await session(k, "owner");
  orgId = await createOrg(owner);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await sql`UPDATE capybara.orgs SET settings = settings - 'deviceNetwork' WHERE id = ${orgId}`.execute(
    raw,
  );
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/** An in-process provider whose devices run each operation on their machine. */
const MACHINE_PROVIDER = "@mode-test";

/**
 * A device of the owner whose provider runs each operation on its machine (an operation boundary
 * allowing work outside the sandbox), as its provider declares.
 */
async function localDevice(): Promise<string> {
  k.app.get(DeviceProviders).register({
    plugin: MACHINE_PROVIDER,
    version: "0.0.0",
    impl: {
      declarations: {
        owner: true,
        outsideSandbox: true,
        privateHosts: true,
        egressAllowlist: false,
        hostServices: false,
      },
    } as DeviceProvider,
  });
  const deviceId = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: ownerId,
      name: `Box ${deviceId.slice(0, 6)}`,
      provider: MACHINE_PROVIDER,
    })
    .execute();
  await sql`UPDATE capybara.devices SET report = ${JSON.stringify({
    revision: "r1",
    description: { en: "Runs commands on this machine" },
    home: null,
    limits: [],
    reset: false,
  })}::jsonb WHERE id = ${deviceId}`.execute(raw);
  return deviceId;
}

async function cloudDevice(): Promise<string> {
  k.app.get(DeviceProviders).register({
    plugin: "@mode-cloud",
    version: "0.0.0",
    impl: {
      declarations: {
        owner: false,
        outsideSandbox: false,
        privateHosts: false,
        egressAllowlist: true,
        hostServices: false,
      },
    } as DeviceProvider,
  });
  const id = randomUUID();
  await db
    .insertInto("devices")
    .values({
      id,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: ownerId,
      name: `Cloud ${id.slice(0, 6)}`,
      provider: "@mode-cloud",
    })
    .execute();
  return id;
}

describe("DevicesService.modeLevel", () => {
  it("a device whose provider runs operations on its machine carries its tier, network and local", async () => {
    const deviceId = await localDevice();
    expect(await modeLevel(deviceId)).toEqual({
      mode: "auto",
      allowedMode: "auto",
      network: { kind: "open-public", hosts: [] },
      local: true,
    });
  });

  it.each([["api.example.com"], []].map((hosts) => ({ hosts })))(
    "only the cloud device follows the organization restriction $hosts",
    async ({ hosts }) => {
      const deviceId = await localDevice();
      await sql`UPDATE capybara.orgs SET settings = settings || ${JSON.stringify({
        deviceNetwork: { hosts },
      })}::jsonb WHERE id = ${orgId}`.execute(raw);
      expect(await modeLevel(deviceId)).toEqual({
        mode: "auto",
        allowedMode: "auto",
        network: { kind: "open-public", hosts: [] },
        local: true,
      });
      expect(await modeLevel(await cloudDevice())).toEqual({
        mode: "sandbox",
        allowedMode: "sandbox",
        network: { kind: "allowlist", hosts },
        local: false,
      });
    },
  );

  it("restores the platform ceiling when the organization stops overriding an empty list", async () => {
    const id = await cloudDevice();
    await sql`UPDATE capybara.orgs SET settings = settings || '{"deviceNetwork":{"hosts":[]}}'::jsonb WHERE id = ${orgId}`.execute(
      raw,
    );
    expect((await modeLevel(id))?.network).toEqual({ kind: "allowlist", hosts: [] });
    await sql`UPDATE capybara.orgs SET settings = settings - 'deviceNetwork' WHERE id = ${orgId}`.execute(
      raw,
    );
    expect((await modeLevel(id))?.network).toEqual({ kind: "allowlist", hosts: ["*.example.com"] });
  });

  it("a local sandbox choice narrows the reported mode without changing the provider capability", async () => {
    const deviceId = await localDevice();
    await db.updateTable("devices").set({ mode: "sandbox" }).where("id", "=", deviceId).execute();
    const policy = await withOrgScope(orgId, () =>
      k.app.get(SandboxService).devicePolicy({ orgId, deviceId }),
    );
    expect(policy).toMatchObject({ mode: "sandbox", allowedMode: "auto" });
    expect(await modeLevel(deviceId)).toMatchObject({ ...policy, local: true });
  });

  it("a provider capability alone does not enable loopback without server consent", async () => {
    const deviceId = await localDevice();
    const box = await withOrgScope(orgId, () =>
      k.app.get(PermissionFacts).deviceSandbox(orgId, deviceId),
    );
    expect(box).toMatchObject({
      boundary: "operation",
      outsideSandbox: true,
      loopbackPorts: false,
    });
  });

  it("a cloud device waiting for a file reset reports the mode and network its instance still has", async () => {
    const id = await cloudDevice();
    expect(await modeLevel(id)).toMatchObject({
      mode: "sandbox",
      local: false,
      network: { kind: "allowlist", hosts: ["*.example.com"] },
    });
    vi.spyOn(k.app.get(SandboxService), "limitsState").mockResolvedValue({
      applied: { mode: "sandbox", network: { kind: "allowlist", hosts: ["a.example.com"] } },
      effective: { mode: "sandbox", network: { kind: "allowlist", hosts: ["*.example.com"] } },
      pendingNextUse: false,
      pendingFilesReset: true,
    });
    expect(await modeLevel(id)).toMatchObject({
      mode: "sandbox",
      network: { kind: "allowlist", hosts: ["a.example.com"] },
    });
    // an unrecorded instance may be wider than the effective limits: the widest is reported
    vi.spyOn(k.app.get(SandboxService), "limitsState").mockResolvedValue({
      applied: null,
      effective: { mode: "sandbox", network: { kind: "allowlist", hosts: ["a.example.com"] } },
      pendingNextUse: false,
      pendingFilesReset: true,
    });
    expect(await modeLevel(id)).toMatchObject({
      mode: "auto",
      network: { kind: "open-public", hosts: [] },
    });
  });
});
