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
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import {
  PermissionConfigPublication,
  permissionConfigFingerprint,
} from "../../src/sandbox/permission-config-publication.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let db: KernelDb;
const log = createLogger("error", { write: () => {} });
type Devices = {
  outsideSandbox?: "allowed" | "off";
  network?: { default?: "open" | "allowlist"; ceiling?: "open" | "allowlist" };
};
const config = (
  devices: Devices = {},
  allowHosts = ["a.example"],
  orgHosts: "extend" | "within" = "extend",
) =>
  KernelConfigSchema.parse({
    db: { url: pgc.url },
    redis: { url: rd.url },
    masterKey: Buffer.alloc(32, 3).toString("base64"),
    roles: ["api"],
    http: { port: 0 },
    marketplaces: { official: { enabled: false } },
    devices,
    sandbox: { limits: { egress: "allowlist", allowHosts, orgHosts } },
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
type Source<T> = { kind: "deployment-setting" } | { kind: "configured"; value: T };
const SETTING = { kind: "deployment-setting" } as const;
const v3 = (
  outsideSandbox: Source<"allowed" | "off"> = SETTING,
  network: { default?: Source<"open" | "allowlist">; ceiling?: Source<"open" | "allowlist"> } = {},
) => ({
  version: 3,
  outsideSandbox,
  network: { default: network.default ?? SETTING, ceiling: network.ceiling ?? SETTING },
  egress: "allowlist",
  orgHosts: "extend",
  allowHosts: ["a.example"],
});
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
  await db.deleteFrom("permission_config_publication").execute();
  await db
    .deleteFrom("deployment_settings")
    .where("key", "in", [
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

it("the v3 projection hashes the exact canonical JSON with fixed property order", () => {
  expect(permissionConfigFingerprint(config())).toBe(sha(v3()));
  expect(
    permissionConfigFingerprint(
      config({ outsideSandbox: "off", network: { ceiling: "allowlist" } }, [
        "b.example",
        "a.example",
        "a.example",
      ]),
    ),
  ).toBe(
    sha({
      ...v3(
        { kind: "configured", value: "off" },
        { ceiling: { kind: "configured", value: "allowlist" } },
      ),
      allowHosts: ["a.example", "b.example"],
    }),
  );
});

it("a change to any new key changes the fingerprint", () => {
  const base = permissionConfigFingerprint(config());
  const variants: Devices[] = [
    { outsideSandbox: "allowed" },
    { outsideSandbox: "off" },
    { network: { default: "open" } },
    { network: { default: "allowlist" } },
    { network: { ceiling: "open" } },
    { network: { ceiling: "allowlist" } },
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
  ["unknown", "4", { version: 4 }],
  ["invalid current shape", undefined, { ...v3(), extra: true }],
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
      () => p.publish(config(), config({ outsideSandbox: "off" })),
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
  await storePublication(v3({ kind: "configured", value: "off" }), fingerprint);
  await expect(publisher().initialize()).rejects.toThrow(/fingerprint/);
  await expect(
    publisher().initialize({ activation: { expectedActiveHash: fingerprint } }),
  ).rejects.toThrow(/fingerprint/);
});

it("startup and activation leave retired settings and device network choices untouched", async () => {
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
        outer_network: JSON.stringify({ kind: "allowlist", hosts: ["old.example"] }),
      })
      .execute(),
  );
  await store("devicesFullAccess", { permission: "off" });
  const initial = await publisher().initialize();
  expect(initial.outcome).toBe("initialized");
  const cfg = config({}, ["a.example"], "within");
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
        .select(["network_mode", "network_hosts"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow(),
    ),
  ).toEqual({ network_mode: null, network_hosts: [] });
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
    k.app.get(SettingsService).update({ devicesNetwork: { ceiling: "allowlist" } }, o.accountId),
  );
  expect(await setting("devicesNetwork")).toEqual({ ceiling: "allowlist" });
  expect(await setting("devicesOutsideSandbox")).toBeUndefined();
  expect(await setting("devicesFullAccess")).toEqual({ permission: "allowed" });
  await withOrgScope(o.id, () =>
    k.app
      .get(OrgSettingsService)
      .update(o.id, { deviceNetwork: { ceiling: "allowlist" } }, o.accountId),
  );
  expect(await o.settings()).toMatchObject({ ...retired, deviceNetwork: { ceiling: "allowlist" } });
  expect(await o.settings()).not.toHaveProperty("outsideSandbox");
});
