import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@capybara-hq/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import {
  applyDevicesNetworkPatch,
  applyDevicesOutsideSandboxPatch,
  DEVICES_ALLOWED_PROFILES_SETTING,
  DEVICES_NETWORK_SETTING,
  DEVICES_OUTSIDE_SANDBOX_SETTING,
  DEVICES_PROJECT_REACH_SETTING,
  orgDeviceSandboxOf,
  parseStoredDevicesNetwork,
  parseStoredDevicesOutsideSandbox,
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
    outsideSandbox?: "allowed" | "off";
    network?: { default?: "open" | "allowlist"; ceiling?: "open" | "allowlist" };
  } = {},
  source: Src = "file",
) => ({
  get: () =>
    ({
      devices: { outsideSandbox: fields.outsideSandbox, network: { ...fields.network } },
    }) as never,
  fieldSource: (path: string) => {
    const v =
      path === "devices.outsideSandbox"
        ? fields.outsideSandbox
        : path === "devices.network.default"
          ? fields.network?.default
          : path === "devices.network.ceiling"
            ? fields.network?.ceiling
            : undefined;
    return v === undefined ? undefined : source;
  },
});

const store = (key: string, value: unknown) =>
  db
    .insertInto("deployment_settings")
    .values({ key, value: JSON.stringify(value) })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify(value) }))
    .execute();

describe("readDeviceSandboxSettings (config > db > default)", () => {
  it("no row and no startup config: allowed, open, open", async () => {
    expect(await readDeviceSandboxSettings(db, configOf())).toMatchObject({
      outsideSandbox: "allowed",
      network: { default: "open", ceiling: "open" },
    });
    expect(await readDeviceSandboxSettingsView(db, configOf())).toMatchObject({
      outsideSandbox: { permission: "allowed", source: "default" },
      network: {
        default: "open",
        ceiling: "open",
        sources: { default: "default", ceiling: "default" },
      },
    });
  });

  it("reads profile and project reach ceilings, failing closed on malformed values", async () => {
    const read = () => readDeviceSandboxSettingsView(db, configOf());
    expect(await read()).toMatchObject({
      allowedProfiles: {
        value: ["request-approval", "approve-for-me", "full-access"],
        source: "default",
      },
      projectReach: { ceiling: "machine", source: { ceiling: "default" } },
    });
    await store(DEVICES_ALLOWED_PROFILES_SETTING, { value: ["request-approval", "full-access"] });
    await store(DEVICES_PROJECT_REACH_SETTING, { ceiling: "paths" });
    expect(await read()).toMatchObject({
      allowedProfiles: { value: ["request-approval", "full-access"], source: "db" },
      projectReach: { ceiling: "paths", source: { ceiling: "db" } },
    });
    await store(DEVICES_ALLOWED_PROFILES_SETTING, { value: ["full-access"] });
    await store(DEVICES_PROJECT_REACH_SETTING, { ceiling: "unknown" });
    expect(await read()).toMatchObject({
      allowedProfiles: { value: ["request-approval"], source: "db" },
      projectReach: { ceiling: "workspace", source: { ceiling: "db" } },
    });
  });

  it("the stored choices apply when the startup config is silent", async () => {
    await store(DEVICES_OUTSIDE_SANDBOX_SETTING, { permission: "off" });
    await store(DEVICES_NETWORK_SETTING, { ceiling: "allowlist" });
    expect(await readDeviceSandboxSettingsView(db, configOf())).toMatchObject({
      outsideSandbox: { permission: "off", source: "db" },
      network: {
        // the default never exceeds the ceiling
        default: "allowlist",
        ceiling: "allowlist",
        sources: { default: "default", ceiling: "db" },
      },
    });
  });

  it("the startup config wins field by field, whatever its source", async () => {
    await store(DEVICES_OUTSIDE_SANDBOX_SETTING, { permission: "allowed" });
    await store(DEVICES_NETWORK_SETTING, { default: "allowlist", ceiling: "allowlist" });
    for (const source of ["env", "file", "nacos"] as const) {
      const view = await readDeviceSandboxSettingsView(
        db,
        configOf({ outsideSandbox: "off", network: { ceiling: "open" } }, source),
      );
      expect(view).toMatchObject({
        outsideSandbox: { permission: "off", source },
        network: {
          default: "allowlist",
          ceiling: "open",
          sources: { default: "db", ceiling: source },
        },
      });
    }
  });

  it("an invalid stored value reads narrower (fail closed) with a warning naming the key", async () => {
    const warns: Record<string, unknown>[] = [];
    const log = { warn: (_m: string, f?: Record<string, unknown>) => warns.push(f ?? {}) };
    await store(DEVICES_OUTSIDE_SANDBOX_SETTING, { permission: "maybe" });
    await store(DEVICES_NETWORK_SETTING, { ceiling: "public" });
    expect(await readDeviceSandboxSettings(db, configOf(), log)).toMatchObject({
      outsideSandbox: "off",
      network: { default: "allowlist", ceiling: "allowlist" },
    });
    expect(warns).toEqual([
      { key: DEVICES_OUTSIDE_SANDBOX_SETTING },
      { key: DEVICES_NETWORK_SETTING },
    ]);
  });
});

it("ignores retired platform keys when current choices are absent or conflict", async () => {
  await store("devicesFullAccess", { permission: "off" });
  await store("devicesAutoMode", { mode: "off" });
  const defaults = { outsideSandbox: "allowed", network: { default: "open", ceiling: "open" } };
  expect(await readDeviceSandboxSettings(db, configOf())).toMatchObject(defaults);
  await store(DEVICES_OUTSIDE_SANDBOX_SETTING, { permission: "allowed" });
  await store(DEVICES_NETWORK_SETTING, { ceiling: "open" });
  expect(await readDeviceSandboxSettings(db, configOf())).toMatchObject(defaults);
});

describe("pure parsers and patches", () => {
  it("parse missing and valid values; narrow invalid ones", () => {
    expect(parseStoredDevicesOutsideSandbox(undefined)).toEqual({});
    expect(parseStoredDevicesOutsideSandbox({ permission: "allowed" })).toEqual({
      permission: "allowed",
    });
    expect(parseStoredDevicesOutsideSandbox("off")).toEqual({ permission: "off" });
    expect(parseStoredDevicesNetwork(undefined)).toEqual({});
    expect(parseStoredDevicesNetwork({ default: "open" })).toEqual({ default: "open" });
    expect(parseStoredDevicesNetwork({ mode: "open" })).toEqual({
      default: "allowlist",
      ceiling: "allowlist",
    });
  });

  it("apply patches: a value replaces, null clears back to the default", () => {
    expect(
      applyDevicesOutsideSandboxPatch({ permission: "allowed" }, { permission: "off" }),
    ).toEqual({ permission: "off" });
    expect(applyDevicesOutsideSandboxPatch({ permission: "off" }, { permission: null })).toEqual(
      {},
    );
    expect(
      applyDevicesNetworkPatch({ default: "allowlist", ceiling: "allowlist" }, { ceiling: null }),
    ).toEqual({ default: "allowlist" });
    expect(applyDevicesNetworkPatch({}, { default: "open", ceiling: "open" })).toEqual({
      default: "open",
      ceiling: "open",
    });
  });

  it("resolve ignores a config value without a source", () => {
    expect(
      resolveDeviceSandboxSettings(
        { outsideSandbox: "off", sources: {} },
        { outsideSandbox: { permission: "allowed" }, network: {} },
      ).outsideSandbox,
    ).toEqual({ permission: "allowed", source: "db" });
  });
});

describe("orgDeviceSandboxOf", () => {
  it("ignores retired org settings and follows only current choices", () => {
    const retired = { autoMode: "off", fullAccess: "off", cloudNetwork: { mode: "allowlist" } };
    expect(orgDeviceSandboxOf(retired)).toEqual({});
    const current = { outsideSandbox: "allowed", deviceNetwork: { default: "open" } };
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
      outsideSandbox: "off",
      deviceNetwork: { default: "allowlist", ceiling: "allowlist", base: "none" },
    });
  });
});
