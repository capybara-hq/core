import { describe, expect, it } from "vitest";
import {
  CAPACITY_FIELD_NAMES,
  CAPACITY_FIELDS,
  CAPACITY_HOT_PATHS,
  resolveCapacity,
  STANDARD_CAPACITY,
  takeCapacityFallbacks,
} from "../../src/config/capacity-presets.js";
import { envName } from "../../src/config/docs.js";
import { configFields } from "../../src/config/fields.js";
import { resolveConfig } from "../../src/config/load.js";
import { KernelConfigSchema } from "../../src/config/schema.js";

const base = {
  db: { url: "postgres://x/y" },
  redis: { url: "redis://x" },
  masterKey: Buffer.alloc(32, 7).toString("base64"),
};

const parse = (extensionHost: object) =>
  KernelConfigSchema.parse({ ...base, extensionHost }).extensionHost.capacity;

describe("extensionHost.capacity presets", () => {
  it("standard is exactly the isolated host's limits before presets existed", () => {
    expect(STANDARD_CAPACITY).toEqual({
      preset: "standard",
      servingLanes: 4,
      callsPerLane: 8,
      maxQueued: 32,
      maxQueuedPerLane: 4,
      maxQueueWaitMs: 15_000,
      preflightsPerOrg: 8,
      controlLanes: 1,
      controlWaiters: 4,
      controlWaitMs: 2_000,
      startsPerSecond: 4,
      controlStartsPerSecond: 2,
      ingressFramesPerSecond: 512,
      ingressBytesPerSecond: 4 * 1024 * 1024,
      idleReapMs: 60_000,
      grantEpochMaxAgeMs: 3_000,
      grantCacheEntries: 10_000,
      grantFullRevalidationMs: 300_000,
    });
    // An unset config and an empty capacity object resolve to the standard preset.
    expect(resolveCapacity(parse({}))).toEqual(STANDARD_CAPACITY);
    expect(resolveCapacity(KernelConfigSchema.parse(base).extensionHost.capacity)).toEqual(
      STANDARD_CAPACITY,
    );
  });

  it("the preset sets every default and an explicit field wins", () => {
    const large = resolveCapacity(parse({ capacity: { preset: "large", callsPerLane: 12 } }));
    for (const field of CAPACITY_FIELD_NAMES) {
      expect(large[field], field).toBe(
        field === "callsPerLane" ? 12 : CAPACITY_FIELDS[field].presets.large,
      );
    }
    const dev = resolveCapacity(parse({ capacity: { preset: "dev" } }));
    expect(dev).toMatchObject({ preset: "dev", servingLanes: 2, idleReapMs: 30_000 });
  });

  it("an invalid value falls back to the preset, is noted, and never fails the config", () => {
    takeCapacityFallbacks();
    const parsed = parse({
      capacity: {
        preset: "huge",
        servingLanes: 0,
        callsPerLane: 2.5,
        maxQueued: "lots",
        grantEpochMaxAgeMs: 4_000,
        idleReapMs: 90_000,
      },
    });
    expect(resolveCapacity(parsed)).toEqual({ ...STANDARD_CAPACITY, idleReapMs: 90_000 });
    expect(takeCapacityFallbacks().sort()).toEqual([
      "extensionHost.capacity.callsPerLane",
      "extensionHost.capacity.grantEpochMaxAgeMs",
      "extensionHost.capacity.maxQueued",
      "extensionHost.capacity.preset",
      "extensionHost.capacity.servingLanes",
    ]);
    // A capacity section that is not an object at all, or has an unknown key, falls back whole.
    expect(resolveCapacity(parse({ capacity: "big" }))).toEqual(STANDARD_CAPACITY);
    expect(resolveCapacity(parse({ capacity: { lanes: 9 } }))).toEqual(STANDARD_CAPACITY);
    expect(takeCapacityFallbacks()).toEqual(["extensionHost.capacity"]);
  });

  it("environment variables set capacity fields, and a bad one does not stop startup", () => {
    const config = resolveConfig(base, {
      CAPYBARA_EXTENSION_HOST__CAPACITY__PRESET: "large",
      CAPYBARA_EXTENSION_HOST__CAPACITY__SERVING_LANES: "6",
      CAPYBARA_EXTENSION_HOST__CAPACITY__CALLS_PER_LANE: "-3",
    });
    expect(resolveCapacity(config.extensionHost.capacity)).toMatchObject({
      preset: "large",
      servingLanes: 6,
      callsPerLane: CAPACITY_FIELDS.callsPerLane.presets.large,
    });
    takeCapacityFallbacks();
  });

  it("documents every field with its env var, preset values and hot flag", () => {
    const fields = configFields(KernelConfigSchema).filter((field) =>
      field.path.startsWith("extensionHost.capacity."),
    );
    expect(fields.map((field) => field.path).sort()).toEqual(
      ["preset", ...CAPACITY_FIELD_NAMES].map((name) => `extensionHost.capacity.${name}`).sort(),
    );
    const lanes = fields.find((field) => field.path === "extensionHost.capacity.servingLanes");
    expect(envName(lanes?.path ?? "")).toBe("CAPYBARA_EXTENSION_HOST__CAPACITY__SERVING_LANES");
    expect(lanes?.meta?.description).toContain("dev 2, standard 4, large 8");
    expect(fields.filter((field) => field.meta?.hot === true).map((field) => field.path)).toEqual(
      CAPACITY_HOT_PATHS,
    );
    // Values read once at host construction need a restart.
    expect(CAPACITY_HOT_PATHS).not.toContain("extensionHost.capacity.grantEpochMaxAgeMs");
    expect(CAPACITY_HOT_PATHS).not.toContain("extensionHost.capacity.preset");
  });
});

describe("metrics org labels config", () => {
  it("defaults to orgs of at least 1,000 members, at most 20 of them", () => {
    expect(KernelConfigSchema.parse(base).metrics).toEqual({
      orgLabelMinMembers: 1000,
      orgLabelMaxOrgs: 20,
    });
    expect(
      KernelConfigSchema.safeParse({ ...base, metrics: { orgLabelMaxOrgs: 500 } }).success,
    ).toBe(false);
  });
});
