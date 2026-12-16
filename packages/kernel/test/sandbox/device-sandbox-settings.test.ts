import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@capybara-hq/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import {
  applyDevicesNetworkPatch,
  DEVICES_ALLOWED_PROFILES_SETTING,
  DEVICES_NETWORK_SETTING,
  orgDeviceSandboxOf,
  parseStoredDevicesNetwork,
  readDeviceSandboxSettings,
  readDeviceSandboxSettingsView,
  resolveDeviceSandboxSettings,
} from "../../src/sandbox/device-sandbox-settings.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  raw = createDb(pg.url, 5);
  db = kernelDb(raw);
});

afterAll(async () => {
  await raw.destroy();
  await pg.stop();
});

beforeEach(async () => {
  await db.deleteFrom("deployment_settings").execute();
});

type Src = "env" | "file" | "nacos";
/** A config holder: the startup config's device sandbox fields and where each comes from. */
const configOf = (
  fields: {
    allowedProfiles?: string[];
    network?: { mode?: "open" | "allowlist"; hosts?: string[] };
  } = {},
  source: Src = "file",
) => ({
  get: () => ({ devices: fields }) as never,
  fieldSource: (path: string) => {
    const fieldsByPath: Record<string, unknown> = {
      "devices.allowedProfiles": fields.allowedProfiles,
      "devices.network.mode": fields.network?.mode,
      "devices.network.hosts": fields.network?.hosts,
    };
    return fieldsByPath[path] === undefined ? undefined : source;
  },
});

const store = (key: string, value: unknown) =>
  db
    .insertInto("deployment_settings")
    .values({ key, value: JSON.stringify(value) })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify(value) }))
    .execute();

describe("readDeviceSandboxSettings (config > db > default)", () => {
  const profiles = ["request-approval", "approve-for-me", "full-access"];
  const stored = { mode: "allowlist" as const, hosts: ["api.example.org"] };
  const unlocked = { mode: false, hosts: false };
  it("denies public access when neither PG nor startup config supplies a policy", async () => {
    expect(await readDeviceSandboxSettings(db, configOf())).toEqual({
      allowedProfiles: profiles,
      network: { mode: "allowlist", hosts: [] },
    });
    expect(await readDeviceSandboxSettingsView(db, configOf())).toEqual({
      allowedProfiles: { value: profiles, source: "default" },
      network: {
        mode: "allowlist",
        hosts: [],
        sources: { mode: "default", hosts: "default" },
        locked: unlocked,
      },
    });
  });

  it("reads the profile restriction and fails closed on malformed values", async () => {
    const read = async () => (await readDeviceSandboxSettingsView(db, configOf())).allowedProfiles;
    await store(DEVICES_ALLOWED_PROFILES_SETTING, { value: ["request-approval", "full-access"] });
    expect(await read()).toEqual({ value: ["request-approval", "full-access"], source: "db" });
    await store(DEVICES_ALLOWED_PROFILES_SETTING, { value: ["full-access"] });
    expect(await read()).toEqual({ value: ["request-approval"], source: "db" });
  });

  it("ignores retired settings with or without a current PG pair", async () => {
    await store("devicesFullAccess", { permission: "off" });
    await store("devicesAutoMode", { mode: "off" });
    await store("devicesOutsideSandbox", { permission: "off" });
    await store("devicesProjectReach", { ceiling: "paths" });
    expect(await readDeviceSandboxSettings(db, configOf())).toEqual({
      allowedProfiles: profiles,
      network: { mode: "allowlist", hosts: [] },
    });
    await store(DEVICES_NETWORK_SETTING, stored);
    expect(await readDeviceSandboxSettingsView(db, configOf())).toEqual({
      allowedProfiles: { value: profiles, source: "default" },
      network: { ...stored, sources: { mode: "db", hosts: "db" }, locked: unlocked },
    });
  });

  it.each(["env", "file", "nacos"] as const)(
    "resolves and locks only the leaves set by %s",
    async (source) => {
      await store(DEVICES_NETWORK_SETTING, stored);
      await store(DEVICES_ALLOWED_PROFILES_SETTING, { value: ["request-approval"] });
      expect(
        await readDeviceSandboxSettingsView(
          db,
          configOf({ network: { mode: "open" }, allowedProfiles: profiles }, source),
        ),
      ).toEqual({
        allowedProfiles: { value: profiles, source },
        network: {
          mode: "open",
          hosts: stored.hosts,
          sources: { mode: source, hosts: "db" },
          locked: { mode: true, hosts: false },
        },
      });
      expect(
        await readDeviceSandboxSettingsView(db, configOf({ network: { hosts: [] } }, source)),
      ).toEqual({
        allowedProfiles: { value: ["request-approval"], source: "db" },
        network: {
          mode: "allowlist",
          hosts: [],
          sources: { mode: "db", hosts: source },
          locked: { mode: false, hosts: true },
        },
      });
    },
  );

  it("denies corrupt PG pairs even when both leaves are masked and logs only the key", async () => {
    for (const bad of [
      { mode: "open" },
      { default: "open", ceiling: "open" },
      { mode: "open", hosts: ["private.local"] },
    ]) {
      const warns: Record<string, unknown>[] = [];
      const log = { warn: (_m: string, f?: Record<string, unknown>) => warns.push(f ?? {}) };
      await store(DEVICES_NETWORK_SETTING, bad);
      const view = await readDeviceSandboxSettingsView(
        db,
        configOf({ network: { mode: "open", hosts: stored.hosts } }),
        log,
      );
      expect(view.network).toEqual({
        mode: "allowlist",
        hosts: [],
        sources: { mode: "db", hosts: "db" },
        locked: { mode: true, hosts: true },
      });
      expect(warns).toEqual([{ key: DEVICES_NETWORK_SETTING }]);
    }
  });

  it("distinguishes missing and malformed pairs and merges a single leaf without mutating PG input", () => {
    expect(parseStoredDevicesNetwork(undefined)).toBeUndefined();
    expect(parseStoredDevicesNetwork(stored)).toEqual(stored);
    expect(parseStoredDevicesNetwork({ mode: "open" })).toBeNull();
    expect(applyDevicesNetworkPatch(stored, { mode: "open" })).toEqual({ ...stored, mode: "open" });
    expect(applyDevicesNetworkPatch(stored, { hosts: [] })).toEqual({
      mode: "allowlist",
      hosts: [],
    });
    expect(applyDevicesNetworkPatch(undefined, { hosts: stored.hosts })).toEqual(stored);
    expect(stored).toEqual({ mode: "allowlist", hosts: ["api.example.org"] });
  });

  it("ignores a config value without a source", () => {
    expect(
      resolveDeviceSandboxSettings({ networkMode: "open", sources: {} }, { network: stored })
        .network,
    ).toMatchObject({
      ...stored,
      sources: { mode: "db", hosts: "db" },
    });
  });
});

describe("orgDeviceSandboxOf", () => {
  it("ignores retired org settings and follows only current choices", () => {
    const retired = {
      projectReach: "workspace",
      outsideSandbox: "off",
      autoMode: "off",
      fullAccess: "off",
      cloudNetwork: { mode: "allowlist" },
    };
    expect(orgDeviceSandboxOf(retired)).toEqual({});
    const current = { deviceNetwork: { hosts: ["a.example.org"] } };
    expect(orgDeviceSandboxOf({ ...retired, ...current })).toEqual(current);
  });

  it("narrows invalid current choices even with permissive retired values", () => {
    expect(
      orgDeviceSandboxOf({
        fullAccess: "allowed",
        cloudNetwork: { mode: "open" },
        outsideSandbox: "unknown",
        deviceNetwork: { default: "unknown" },
      }),
    ).toEqual({
      deviceNetwork: { hosts: [] },
    });
  });
});
