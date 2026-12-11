import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { DeviceSettingsPush } from "../../src/dial-in/device-settings.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { legacyDbFor } from "../helpers/conversations.js";
import { EnvelopeMachine } from "../helpers/dial-in-machine.js";
import { accountsFor } from "../helpers/identity.js";
import {
  createOrg,
  enableDeviceProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
} from "../helpers/runs.js";

/**
 * Keep awake as a device setting (device model simplification design, §6.1): `PATCH
 * /devices/:id` with `keepAwake` stores it for a device with an owner (a dial-in device) and sends
 * it to the connected machine as a `settings` request, best effort; a device without an owner
 * refuses it. After a `capybara-device` hello the stored value is sent again.
 */

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/plugins/${name}/index.ts`, import.meta.url));

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let root: string;
let owner: Req;
let ownerId: string;
let orgId: string;
const open: EnvelopeMachine[] = [];

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = legacyDbFor(raw);
  root = await mkdtemp(join(tmpdir(), "cap-keep-awake-"));
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api", "worker", "gateway"],
        extensions: [fixture("device-fake"), fixture("fake-dial-in")],
        extensionConfig: { "device-fake": { root } },
      },
    ),
  );
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  owner = await session(k, "owner");
  orgId = await createOrg(owner);
  await enableDeviceProviders(k, orgId);
  await waitFor(async () => k.app.get(DeviceProviders).forDevice("fake-dial-in") ?? null);
});

afterEach(() => {
  for (const m of open.splice(0)) m.close();
});

afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
  if (root) await rm(root, { recursive: true, force: true });
});

const base = () => `/api/v1/orgs/${orgId}/devices`;

/** A dial-in device of the owner (a device with an owner) with its machine connected. */
async function connectedDevice(name: string) {
  const issued = await withOrgScope(orgId, () =>
    k.app.get(TransactionHost).run(async () => {
      const { id: deviceId } = await k.app
        .get(DevicesService)
        .createDialIn(orgId, ownerId, "fake-dial-in", name);
      const machine = await k.app.get(DialInMachines).issue({
        orgId,
        deviceId,
        accountId: ownerId,
        name: name.toLowerCase(),
        os: "linux",
        arch: "x64",
        programVersion: "0.1.0",
      });
      return { deviceId, ...machine };
    }),
  );
  const machine = new EnvelopeMachine(
    `ws://127.0.0.1:${k.port}/device/connect`,
    issued.credential,
    () => null,
  );
  open.push(machine);
  await machine.ready;
  return { deviceId: issued.deviceId, machine };
}

it("PATCH keepAwake on an owner device is sent to the machine", async () => {
  const { deviceId, machine } = await connectedDevice("Laptop");
  const before = await owner({ method: "GET", url: `${base()}/${deviceId}` });
  expect((before.json() as { device: { keepAwake: string } }).device.keepAwake).toBe("while-busy");
  const res = await owner({
    method: "PATCH",
    url: `${base()}/${deviceId}`,
    payload: { keepAwake: "connected" },
  });
  expect(res.statusCode, res.body).toBe(200);
  expect((res.json() as { device: { keepAwake: string } }).device.keepAwake).toBe("connected");
  const frame = await machine.next((f) => f.type === "req" && f.op === "settings");
  expect(frame).toMatchObject({ op: "settings", args: { keepAwake: "connected" } });
  const row = await db
    .selectFrom("devices")
    .select("keep_awake")
    .where("id", "=", deviceId)
    .executeTakeFirstOrThrow();
  expect(row.keep_awake).toBe("connected");
  // a capybara-device hello gets the stored value again; another program's protocol does not
  const push = k.app.get(DeviceSettingsPush);
  expect(await withOrgScope(orgId, () => push.sendCurrent(orgId, deviceId, "fake-dial-in/1"))).toBe(
    false,
  );
  expect(
    await withOrgScope(orgId, () => push.sendCurrent(orgId, deviceId, DEVICE_DIAL_IN_PROTOCOL)),
  ).toBe(true);
  const again = await machine.next(
    (f) => f.type === "req" && f.op === "settings" && f !== frame,
  );
  expect(again).toMatchObject({ args: { keepAwake: "connected" } });
});

it("PATCH keepAwake is refused on a device without an owner", async () => {
  const created = await owner({
    method: "POST",
    url: base(),
    payload: { name: "Cloud", provider: "device-fake" },
  });
  expect(created.statusCode, created.body).toBe(201);
  const deviceId = (created.json() as { device: { id: string } }).device.id;
  const res = await owner({
    method: "PATCH",
    url: `${base()}/${deviceId}`,
    payload: { keepAwake: "off" },
  });
  expect(res.statusCode).toBe(400);
  expect((res.json() as { error: { code: string } }).error.code).toBe(
    "device.setting_not_allowed",
  );
  const view = await owner({ method: "GET", url: `${base()}/${deviceId}` });
  expect((view.json() as { device: { keepAwake: string | null } }).device.keepAwake).toBeNull();
  // an unknown value is a validation error
  const bad = await owner({
    method: "PATCH",
    url: `${base()}/${deviceId}`,
    payload: { keepAwake: "always" },
  });
  expect(bad.statusCode).toBe(400);
});
