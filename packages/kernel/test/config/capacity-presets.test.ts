import { describe, expect, it, vi } from "vitest";
import {
  CAPACITY_FIELD_NAMES,
  CAPACITY_FIELDS,
  CAPACITY_HOT_PATHS,
  resolveCapacity,
  STANDARD_CAPACITY,
  takeConfigFallbacks,
} from "../../src/config/capacity-presets.js";
import { envName } from "../../src/config/docs.js";
import { configFields } from "../../src/config/fields.js";
import { checkConfig, resolveConfig } from "../../src/config/load.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";

const base = {
  db: { url: "postgres://x/y" },
  redis: { url: "redis://x" },
  masterKey: Buffer.alloc(32, 7).toString("base64"),
};

const parse = (extensionHost: object) =>
  KernelConfigSchema.parse({ ...base, extensionHost }).extensionHost.capacity;

describe("extensionHost.capacity presets", () => {
  it("standard defaults to the C2 group and class limits", () => {
    expect(STANDARD_CAPACITY).toEqual({
      preset: "standard",
      laneClass: "auto",
      servingLanes: 8,
      maxLanesPerGroup: 8,
      callsPerLane: 16,
      standardStreamsPerLane: 16,
      streamCallsPerLane: 32,
      streamStreamsPerLane: 200,
      scaleUpQueueMs: 50,
      maxQueued: 1_024,
      maxQueuedPerLane: 256,
      maxQueuedPerOrg: 256,
      maxQueuedPerPrincipal: 32,
      maxUnaryPerPrincipal: 8,
      maxUnaryPerPrincipalLanePercent: 50,
      maxStreamsPerPrincipal: 16,
      maxQueueWaitMs: 10_000,
      callbackLoopTargetPercent: 60,
      callbacksPerPrincipal: 8,
      adaptiveCapLoopTargetPercent: 40,
      backendIdleMs: 10_000,
      backendsPerLogin: 4,
      preflightsPerOrg: 8,
      controlLanes: 2,
      controlWaiters: 4,
      controlWaitMs: 10_000,
      startsPerSecond: 8,
      controlStartsPerSecond: 2,
      ingressFramesPerSecond: 5_000,
      ingressBytesPerSecond: 16 * 1024 * 1024,
      idleReapMs: 120_000,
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
    expect(
      resolveCapacity(parse({ capacity: { maxUnaryPerPrincipalLanePercent: 30 } })),
    ).toMatchObject({ maxUnaryPerPrincipalLanePercent: 30 });
    const dev = resolveCapacity(parse({ capacity: { preset: "dev" } }));
    expect(dev).toMatchObject({ preset: "dev", servingLanes: 2, idleReapMs: 30_000 });
  });

  it("an invalid value falls back to the preset, is noted, and never fails the config", () => {
    takeConfigFallbacks();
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
    expect(takeConfigFallbacks().sort()).toEqual([
      "extensionHost.capacity.callsPerLane",
      "extensionHost.capacity.grantEpochMaxAgeMs",
      "extensionHost.capacity.maxQueued",
      "extensionHost.capacity.preset",
      "extensionHost.capacity.servingLanes",
    ]);
    // A section that is not an object at all falls back whole.
    expect(resolveCapacity(parse({ capacity: "big" }))).toEqual(STANDARD_CAPACITY);
    expect(takeConfigFallbacks()).toEqual(["extensionHost.capacity"]);
  });

  it("drops an unknown key with a warning and keeps the valid explicit fields", () => {
    takeConfigFallbacks();
    const parsed = parse({ capacity: { unknownLimit: 9, callsPerLane: 12, servingLanes: 0 } });
    expect(parsed).toEqual({ callsPerLane: 12 });
    expect(resolveCapacity(parsed)).toEqual({ ...STANDARD_CAPACITY, callsPerLane: 12 });
    expect(takeConfigFallbacks().sort()).toEqual([
      "extensionHost.capacity.servingLanes",
      "extensionHost.capacity.unknownLimit",
    ]);
  });

  it("environment variables set capacity fields, and a bad one does not stop startup", () => {
    const config = resolveConfig(base, {
      CAPYBARA_EXTENSION_HOST__CAPACITY__PRESET: "large",
      CAPYBARA_EXTENSION_HOST__CAPACITY__SERVING_LANES: "6",
      CAPYBARA_EXTENSION_HOST__CAPACITY__LANES__MODE: "dedicated",
      CAPYBARA_EXTENSION_HOST__CAPACITY__LANE_CLASS: "stream",
      CAPYBARA_EXTENSION_HOST__CAPACITY__CALLS_PER_LANE: "-3",
    });
    expect(config.extensionHost.capacity?.lanes?.mode).toBe("dedicated");
    expect(resolveCapacity(config.extensionHost.capacity)).toMatchObject({
      preset: "large",
      servingLanes: 6,
      laneClass: "stream",
      callsPerLane: CAPACITY_FIELDS.callsPerLane.presets.large,
    });
    takeConfigFallbacks();
  });

  it.each(["dedicated", "auto"])("accepts the %s lane preference", (mode) => {
    expect(parse({ capacity: { lanes: { mode } } })?.lanes?.mode).toBe(mode);
  });

  it.each(["pooled", "unknown"])(
    "warns on %s and preserves independent capacity fields",
    (mode) => {
      takeConfigFallbacks();
      const parsed = parse({ capacity: { lanes: { mode }, callsPerLane: 11 } });
      expect(parsed?.lanes?.mode).toBeUndefined();
      expect(resolveCapacity(parsed).callsPerLane).toBe(11);
      expect(takeConfigFallbacks()).toEqual(["extensionHost.capacity.lanes.mode"]);
    },
  );

  it("documents every field with its env var, preset values and hot flag", () => {
    const fields = configFields(KernelConfigSchema).filter((field) =>
      field.path.startsWith("extensionHost.capacity."),
    );
    expect(fields.map((field) => field.path).sort()).toEqual(
      ["preset", "laneClass", "lanes.mode", ...CAPACITY_FIELD_NAMES]
        .map((name) => `extensionHost.capacity.${name}`)
        .sort(),
    );
    for (const field of fields) expect(field.meta?.platformOnly, field.path).toBe(true);
    const lanes = fields.find((field) => field.path === "extensionHost.capacity.servingLanes");
    expect(envName(lanes?.path ?? "")).toBe("CAPYBARA_EXTENSION_HOST__CAPACITY__SERVING_LANES");
    expect(lanes?.meta?.description).toContain("dev 2, standard 8, large 16");
    expect(fields.filter((field) => field.meta?.hot === true).map((field) => field.path)).toEqual(
      CAPACITY_HOT_PATHS,
    );
    // Values read once at host construction need a restart.
    expect(CAPACITY_HOT_PATHS).not.toContain("extensionHost.capacity.grantEpochMaxAgeMs");
    expect(CAPACITY_HOT_PATHS).not.toContain("extensionHost.capacity.preset");
    expect(CAPACITY_HOT_PATHS).not.toContain("extensionHost.capacity.callsPerLane");
  });
});

describe("metrics org labels config", () => {
  it("defaults to orgs of at least 1,000 members, at most 20 of them", () => {
    expect(KernelConfigSchema.parse(base).metrics).toEqual({
      orgLabelMinMembers: 1000,
      orgLabelMaxOrgs: 20,
    });
  });

  it("falls back per field to the default with a warning, never failing the config", () => {
    takeConfigFallbacks();
    const parsed = KernelConfigSchema.safeParse({
      ...base,
      metrics: { orgLabelMaxOrgs: 500, orgLabelMinMembers: 250 },
    });
    expect(parsed.success && parsed.data.metrics).toEqual({
      orgLabelMinMembers: 250,
      orgLabelMaxOrgs: 20,
    });
    expect(takeConfigFallbacks()).toEqual(["metrics.orgLabelMaxOrgs"]);
  });
});

describe("config fallback warnings", () => {
  it("are logged by the config service at startup and after a reload", async () => {
    const warn = vi.fn();
    const log = { warn, info: vi.fn(), error: vi.fn(), setLevel: vi.fn(), addSecrets: vi.fn() };
    takeConfigFallbacks();
    const config = KernelConfigSchema.parse({
      ...base,
      extensionHost: { capacity: { callsPerLane: -1 } },
    });
    const service = new KernelConfigService({ config, env: {} }, log as never);
    expect(warn).toHaveBeenCalledWith(
      "invalid config values fell back to their preset or default",
      {
        keys: ["extensionHost.capacity.callsPerLane"],
      },
    );
    warn.mockClear();
    await service.apply({ ...base, metrics: { orgLabelMinMembers: 0 } });
    expect(warn).toHaveBeenCalledWith(
      "invalid config values fell back to their preset or default",
      {
        keys: ["metrics.orgLabelMinMembers"],
      },
    );
  });

  it("are kept as the config in use's fallbacks: replaced by an applied reload, kept by a rejected one", async () => {
    const log = {
      warn: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
      setLevel: vi.fn(),
      addSecrets: vi.fn(),
    };
    takeConfigFallbacks();
    const config = KernelConfigSchema.parse({
      ...base,
      extensionHost: { capacity: { preset: "huge", callsPerLane: -1 } },
    });
    const service = new KernelConfigService({ config, env: {} }, log as never);
    expect(service.configFallbacks()).toEqual([
      "extensionHost.capacity.callsPerLane",
      "extensionHost.capacity.preset",
    ]);
    // a rejected reload keeps the config, and with it the fallbacks
    await service.apply({
      ...base,
      db: { url: 7 },
      metrics: { orgLabelMinMembers: 0 },
    });
    expect(log.error).toHaveBeenCalled();
    expect(service.configFallbacks()).toEqual([
      "extensionHost.capacity.callsPerLane",
      "extensionHost.capacity.preset",
    ]);
    await service.apply({ ...base, metrics: { orgLabelMinMembers: 0 } });
    expect(service.configFallbacks()).toEqual(["metrics.orgLabelMinMembers"]);
    await service.apply({ ...base });
    expect(service.configFallbacks()).toEqual([]);
  });
});

describe("checkConfig", () => {
  const env = {
    CAPYBARA_DB__URL: base.db.url,
    CAPYBARA_REDIS__URL: base.redis.url,
    CAPYBARA_MASTER_KEY: base.masterKey,
  };

  it("names the source and no fallback for a clean config", async () => {
    expect(await checkConfig(env)).toEqual({ source: "file", fallbacks: [] });
  });

  it("returns the sorted fallbacks of this check only, and leaves none behind", async () => {
    expect(
      await checkConfig({
        ...env,
        CAPYBARA_EXTENSION_HOST__CAPACITY__PRESET: "huge",
        CAPYBARA_METRICS__ORG_LABEL_MIN_MEMBERS: "0",
      }),
    ).toEqual({
      source: "file",
      fallbacks: ["extensionHost.capacity.preset", "metrics.orgLabelMinMembers"],
    });
    expect(takeConfigFallbacks()).toEqual([]);
  });

  it("throws a ConfigError for an invalid config", async () => {
    await expect(checkConfig({ ...env, CAPYBARA_CONFIG_SOURCE: "consul" })).rejects.toThrow(
      /unknown config source/,
    );
  });
});
