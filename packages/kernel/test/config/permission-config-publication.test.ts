import { createHash, randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { SettingsService } from "../../src/identity/settings.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OutboxDispatcher } from "../../src/infra/outbox/outbox.dispatcher.js";
import { createLogger } from "../../src/log.js";
import { OrgSettingsService } from "../../src/orgs/settings.service.js";
import { readDeviceSandboxSettingsView } from "../../src/sandbox/device-sandbox-settings.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import {
  PermissionConfigPublication,
  permissionConfigFingerprint,
} from "../../src/sandbox/permission-config-publication.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";
import { activeV4, conversions } from "../migrations/fixtures/device-public-network.js";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let db: KernelDb;
const log = createLogger("error", { write: () => {} });
type Devices = {
  network?: { mode?: "open" | "allowlist"; hosts?: string[] };
  allowedProfiles?: string[];
};
const config = (devices: Devices = {}) =>
  KernelConfigSchema.parse({
    db: { url: pgc.url },
    redis: { url: rd.url },
    masterKey: Buffer.alloc(32, 3).toString("base64"),
    roles: ["api"],
    http: { port: 0 },
    marketplaces: { official: { enabled: false } },
    devices,
  });
const publisher = (cfg = config()) => {
  const service = new KernelConfigService({ config: cfg, env: {} }, log);
  return new PermissionConfigPublication(
    db,
    k.app.get(TransactionHost),
    service,
    k.app.get(PermissionCeilingWrites),
    log,
  );
};
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const SETTING = { kind: "deployment-setting" } as const;
const v4 = { version: 4, network: { mode: SETTING, hosts: SETTING } };
const storePublication = (p: unknown, fingerprint: string) =>
  db
    .insertInto("permission_config_publication")
    .values({ id: "platform", fingerprint, projection: JSON.stringify(p) })
    .execute();
const row = () =>
  db
    .selectFrom("permission_config_publication")
    .select(["fingerprint", "projection"])
    .where("id", "=", "platform")
    .executeTakeFirstOrThrow();
const setting = async (key: string) =>
  (
    await db
      .selectFrom("deployment_settings")
      .select("value")
      .where("key", "=", key)
      .executeTakeFirst()
  )?.value;
const store = (key: string, value: unknown) =>
  db
    .insertInto("deployment_settings")
    .values({ key, value: JSON.stringify(value) })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify(value) }))
    .execute();
const authority = () =>
  asPlatform("test: snapshot deployment-wide permission authority and outbox", async () => ({
    epochs: await db.selectFrom("permission_authority_epochs").selectAll().execute(),
    outbox: await db.selectFrom("outbox").selectAll().execute(),
  }));
async function org(settings: Record<string, unknown>) {
  const accountId = randomUUID(),
    id = randomUUID();
  await db
    .insertInto("accounts")
    .values({ id: accountId, display_name: "R3", email: null })
    .execute();
  await db
    .insertInto("orgs")
    .values({
      id,
      slug: id,
      name: "R3",
      created_by: accountId,
      settings: JSON.stringify(settings),
    })
    .execute();
  await withOrgScope(id, () =>
    db
      .insertInto("memberships")
      .values({ org_id: id, account_id: accountId, role: "owner" })
      .execute(),
  );

  return {
    id,
    accountId,
    settings: async () =>
      (
        await db
          .selectFrom("orgs")
          .select("settings")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).settings,
  };
}

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(config(), { env: {}, logger: log });
  db = k.app.get(KernelDb);
  vi.spyOn(k.app.get(OutboxDispatcher), "dispatchOwn").mockResolvedValue();
});
beforeEach(async () => {
  await db.deleteFrom("permission_config_stage").execute();
  await db.deleteFrom("permission_authority_epochs").execute();
  await db.deleteFrom("permission_config_publication").execute();
  await db
    .deleteFrom("deployment_settings")
    .where("key", "in", [
      "devicesAllowedProfiles",
      "devicesProjectReach",
      "devicesAutoMode",
      "devicesFullAccess",
      "devicesOutsideSandbox",
      "devicesNetwork",
    ])
    .execute();
  await db.deleteFrom("orgs").execute();
});
afterAll(async () => {
  await k?.close();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

it("hashes canonical v4 JSON with fixed property order", () => {
  expect(permissionConfigFingerprint(config())).toBe(sha(v4));
  expect(
    permissionConfigFingerprint(
      config({ network: { mode: "allowlist", hosts: ["b.example", "a.example", "a.example"] } }),
    ),
  ).toBe(
    sha({
      version: 4,
      network: {
        mode: { kind: "configured", value: "allowlist" },
        hosts: { kind: "configured", value: ["a.example", "b.example"] },
      },
    }),
  );
});
it("a change to any permission leaf changes the fingerprint", () => {
  const base = permissionConfigFingerprint(config());
  const variants: Devices[] = [
    { network: { mode: "open" } },
    { network: { mode: "allowlist" } },
    { network: { hosts: [] } },
    { network: { hosts: ["a.example"] } },
    { allowedProfiles: ["request-approval"] },
  ];
  const hashes = variants.map((d) => permissionConfigFingerprint(config(d)));
  expect(new Set([base, ...hashes]).size).toBe(variants.length + 1);
});

it.each([
  [
    "unversioned",
    "1",
    { autoMode: SETTING, egress: "allowlist", orgHosts: "extend", allowHosts: ["a.example"] },
  ],
  [
    "version 2",
    "2",
    {
      version: 2,
      fullAccess: SETTING,
      egress: "allowlist",
      orgHosts: "extend",
      allowHosts: ["a.example"],
    },
  ],
  ["explicit version 1", "1", { version: 1 }],
  ["legacy v3", "3", JSON.parse(conversions[0].v3.bytes)],
  ["unknown", "5", { version: 5 }],
  ["invalid current shape", undefined, { ...v4, extra: true }],
])(
  "refuses an unsupported publication (%s) at startup and activation",
  async (_, version, projection) => {
    const fingerprint = sha(projection);
    await storePublication(projection, fingerprint);
    const before = await authority();
    const p = publisher();
    for (const operation of [
      () => p.initialize(),
      () => p.initialize({ activation: { expectedActiveHash: fingerprint } }),
      () => p.publish(config(), config({ network: { mode: "open" } })),
    ]) {
      if (version === undefined) {
        await expect(operation()).rejects.toThrow();
      } else {
        await expect(operation()).rejects.toMatchObject({
          name: "SandboxScopeDeniedError",
          message: `unsupported permission publication version ${version}`,
        });
      }
    }
    expect(await row()).toEqual({ fingerprint, projection });
    expect(await authority()).toEqual(before);
  },
);

it("rejects a current publication whose fingerprint does not match its contents", async () => {
  const fingerprint = permissionConfigFingerprint(config());
  await storePublication(JSON.parse(activeV4.modeOnly.bytes), fingerprint);
  await expect(publisher().initialize()).rejects.toThrow(/fingerprint/);
  await expect(
    publisher().initialize({ activation: { expectedActiveHash: fingerprint } }),
  ).rejects.toThrow(/fingerprint/);
});

it("startup and profile activation leave retired settings and device identity untouched", async () => {
  const initial = await publisher().initialize();
  expect(initial.outcome).toBe("initialized");
  const o = await org({ fullAccess: "off", cloudNetwork: { mode: "allowlist" } });
  const id = randomUUID();
  await withOrgScope(o.id, () =>
    db
      .insertInto("devices")
      .values({
        id,
        org_id: o.id,
        owner_kind: "personal",
        owner_account_id: o.accountId,
        mode: "sandbox",
      })
      .execute(),
  );
  await store("devicesFullAccess", { permission: "off" });
  const cfg = config({ allowedProfiles: ["request-approval"] });
  expect(
    (await publisher(cfg).initialize({ activation: { expectedActiveHash: initial.activeHash } }))
      .outcome,
  ).toBe("activated");
  expect(await o.settings()).toEqual({ fullAccess: "off", cloudNetwork: { mode: "allowlist" } });
  expect(await setting("devicesFullAccess")).toEqual({ permission: "off" });
  expect(await setting("devicesOutsideSandbox")).toBeUndefined();
  expect(await setting("devicesNetwork")).toBeUndefined();
  expect(
    await withOrgScope(o.id, () =>
      db
        .selectFrom("devices")
        .select(["id", "owner_account_id"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow(),
    ),
  ).toEqual({ id, owner_account_id: o.accountId });
});

it("reads PG fallback under the platform lock without hashing it", async () => {
  const cfg = config({ network: { mode: "open" } });
  const service = new KernelConfigService({ config: cfg, env: {} }, log);
  const publisherForMode = publisher(cfg);
  expect((await publisherForMode.initialize()).activeHash).toBe(activeV4.modeOnly.hash);
  const warn = vi.fn();
  const read = () =>
    k.app.get(TransactionHost).run(async () => {
      await k.app.get(PermissionCeilingWrites).lock({}, "platform");
      return (await readDeviceSandboxSettingsView(db.db, service, { warn })).network;
    });
  await store("devicesNetwork", { mode: "allowlist", hosts: ["z.example", "a.example"] });
  expect(await read()).toEqual({
    mode: "open",
    hosts: ["a.example", "z.example"],
    sources: { mode: "file", hosts: "db" },
    locked: { mode: true, hosts: false },
  });
  await store("devicesNetwork", { mode: "open", hosts: ["private.local"] });
  expect(await read()).toMatchObject({ mode: "allowlist", hosts: [] });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private.local");
  expect((await publisherForMode.initialize()).outcome).toBe("matching");
  expect((await row()).fingerprint).toBe(activeV4.modeOnly.hash);
});

it("a current settings patch writes only the requested permission settings", async () => {
  await publisher().initialize();
  const retired = { fullAccess: "allowed", cloudNetwork: { mode: "open" } };
  const o = await org(retired);
  await store("devicesFullAccess", { permission: "allowed" });
  await db
    .updateTable("accounts")
    .set({ is_super_admin: true })
    .where("id", "=", o.accountId)
    .execute();
  await asPlatform("test: use the platform scope of the super-admin settings route", () =>
    k.app.get(SettingsService).update({ devicesNetwork: { mode: "allowlist" } }, o.accountId),
  );
  expect(await setting("devicesNetwork")).toEqual({ mode: "allowlist", hosts: [] });
  expect(await setting("devicesOutsideSandbox")).toBeUndefined();
  expect(await setting("devicesFullAccess")).toEqual({ permission: "allowed" });
  await withOrgScope(o.id, () =>
    k.app.get(OrgSettingsService).update(o.id, { deviceNetwork: { hosts: [] } }, o.accountId),
  );
  expect(await o.settings()).toMatchObject({ ...retired, deviceNetwork: { hosts: [] } });
  expect(await o.settings()).not.toHaveProperty("outsideSandbox");
});
