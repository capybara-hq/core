/**
 * `extensionHost.capacity`: the isolated extension host's limits, by preset (isolation capacity
 * spec 2026-12-04, §3 "Configuration"; plan task 1.2c).
 *
 * `preset` picks every default; a field set explicitly wins over its preset value. An invalid value
 * (out of range, wrong type) falls back to the preset and never fails startup: the schema catches
 * it per field and records the path, and the extension host logs the fallback.
 *
 * The `standard` preset is exactly the limits the isolated host had as constants before this
 * change, so a deployment that sets nothing keeps today's behaviour. The `dev` and `large` values
 * stay within today's lane model (one serving lane per role, mode and org). `large` sets the
 * ingress total to spec §6.2's abuse bound for the `standard` lane class (5,000 frames/s and
 * 16 MiB/s per extension per replica) and never above it. Until C2 that total is still split
 * across the extension's lanes (stopping the split is C2 work, §6.2), so each of its 10 lanes
 * (8 serving + 2 control) gets 500 frames/s and about 1.6 MiB/s, against about 102 frames/s and
 * 838 KB/s at `standard`. The VM baseline of 2026-12-05 traced nearly every `overloaded` refusal
 * to that per-lane share (`callback_budget`). The lane groups, classes and fair queuing of C2
 * replace several of these fields and revise the presets then (spec §3, "C1 note").
 *
 * Per-extension and per-org overrides (`extension_capacity_overrides`, plan task 2.2e) layer on top
 * of {@link resolveCapacity}'s result; they are not part of the deployment config.
 */

export const CAPACITY_PRESETS = ["dev", "standard", "large"] as const;
export type CapacityPreset = (typeof CAPACITY_PRESETS)[number];
export const DEFAULT_CAPACITY_PRESET: CapacityPreset = "standard";

interface CapacityFieldSpec {
  min: number;
  max: number;
  /** Read at each new admission or lane start, so a hot reload applies without a restart. */
  hot: boolean;
  description: string;
  presets: Readonly<Record<CapacityPreset, number>>;
}

const MIB = 1024 * 1024;

export const CAPACITY_FIELDS = {
  servingLanes: {
    min: 1,
    max: 64,
    hot: true,
    description:
      "Serving lanes (sandboxed processes) each isolated extension may run per replica; a lane serves one role, mode and org",
    presets: { dev: 2, standard: 4, large: 8 },
  },
  callsPerLane: {
    min: 1,
    max: 256,
    hot: true,
    description:
      "Concurrent calls one serving lane admits; the extension's calls per replica are capped at servingLanes x callsPerLane",
    presets: { dev: 8, standard: 8, large: 16 },
  },
  maxQueued: {
    min: 1,
    max: 65_536,
    hot: true,
    description:
      "Calls of one isolated extension that may wait for a lane per replica; beyond it a call is rejected as overloaded",
    presets: { dev: 32, standard: 32, large: 128 },
  },
  maxQueuedPerLane: {
    min: 1,
    max: 4_096,
    hot: true,
    description:
      "Calls that may wait for one lane key (role, mode and org) of an extension per replica",
    presets: { dev: 4, standard: 4, large: 8 },
  },
  maxQueueWaitMs: {
    min: 100,
    max: 120_000,
    hot: true,
    description:
      "Milliseconds a call waits for a serving lane before it is rejected as overloaded (also the lane initialize timeout)",
    presets: { dev: 15_000, standard: 15_000, large: 15_000 },
  },
  preflightsPerOrg: {
    min: 1,
    max: 1_024,
    hot: true,
    description:
      "Calls of one org (or deployment role) that may resolve config and check their grant at once per extension and replica",
    presets: { dev: 8, standard: 8, large: 16 },
  },
  controlLanes: {
    min: 1,
    max: 16,
    hot: true,
    description:
      "Control lanes (registration and setup checks) each isolated extension may run at once per replica",
    presets: { dev: 1, standard: 1, large: 2 },
  },
  controlWaiters: {
    min: 1,
    max: 1_024,
    hot: true,
    description: "Registrations and setup checks that may wait for a control lane per extension",
    presets: { dev: 4, standard: 4, large: 8 },
  },
  controlWaitMs: {
    min: 100,
    max: 60_000,
    hot: true,
    description:
      "Milliseconds a registration or setup check waits for a control lane before it is rejected",
    presets: { dev: 2_000, standard: 2_000, large: 2_000 },
  },
  startsPerSecond: {
    min: 1,
    max: 1_000,
    hot: true,
    description: "Serving lane starts per second per extension and replica",
    presets: { dev: 4, standard: 4, large: 8 },
  },
  controlStartsPerSecond: {
    min: 1,
    max: 1_000,
    hot: true,
    description: "Control lane starts per second per extension and replica",
    presets: { dev: 2, standard: 2, large: 4 },
  },
  ingressFramesPerSecond: {
    min: 16,
    max: 10_000_000,
    hot: true,
    description:
      "RPC frames per second an extension's lanes may send to the kernel per replica, split evenly across servingLanes + controlLanes; a new lane takes its share",
    presets: { dev: 512, standard: 512, large: 5_000 },
  },
  ingressBytesPerSecond: {
    min: 65_536,
    max: 1_073_741_824,
    hot: true,
    description:
      "RPC bytes per second an extension's lanes may send to the kernel per replica, split like ingressFramesPerSecond",
    presets: { dev: 4 * MIB, standard: 4 * MIB, large: 16 * MIB },
  },
  idleReapMs: {
    min: 1_000,
    max: 3_600_000,
    hot: true,
    description: "Milliseconds a serving lane stays up without calls before it is stopped",
    presets: { dev: 30_000, standard: 60_000, large: 60_000 },
  },
  grantEpochMaxAgeMs: {
    min: 1_500,
    max: 3_500,
    hot: false,
    description:
      "Milliseconds a replica trusts its cached isolated extension grants after its last successful read of the grant epoch (read every second); when the epoch is older, new isolated calls wait for a fresh read and are refused if it fails. Kept below the 4 s fence deadline, which leaves 1 s of slack under the 5 s revocation bound",
    presets: { dev: 3_000, standard: 3_000, large: 3_000 },
  },
  grantCacheEntries: {
    min: 1,
    max: 10_000_000,
    hot: false,
    description:
      "Maximum isolated extension grants (one per running extension instance and org) each replica caches; the least recently used idle grant is evicted first, and a call is refused when every cached grant is in use",
    presets: { dev: 1_000, standard: 10_000, large: 50_000 },
  },
  grantFullRevalidationMs: {
    min: 10_000,
    max: 86_400_000,
    hot: false,
    description:
      "Milliseconds after which a cached grant confirmed at the current grant epoch is checked against PostgreSQL again anyway (a backstop, not the revocation path)",
    presets: { dev: 300_000, standard: 300_000, large: 300_000 },
  },
} as const satisfies Record<string, CapacityFieldSpec>;

export type CapacityField = keyof typeof CAPACITY_FIELDS;
export const CAPACITY_FIELD_NAMES = Object.keys(CAPACITY_FIELDS) as CapacityField[];

/** The resolved limits: every field has a value. */
export type IsolatedCapacity = { readonly preset: CapacityPreset } & {
  readonly [K in CapacityField]: number;
};

/** The parsed config object: fields left out (or invalid) are undefined. */
export type CapacityConfig = {
  preset?: CapacityPreset | undefined;
} & { [K in CapacityField]?: number | undefined };

/** The config docs description of a field, with its preset values. */
export function capacityDescription(field: CapacityField): string {
  const spec: CapacityFieldSpec = CAPACITY_FIELDS[field];
  const values = CAPACITY_PRESETS.map((preset) => `${preset} ${spec.presets[preset]}`).join(", ");
  return `${spec.description}. Default from extensionHost.capacity.preset (${values}); an explicit value wins, an invalid one falls back to the preset${spec.hot ? "; applies to new admissions and lane starts without a restart" : ""}`;
}

/** Whether a value is valid for a field: an integer within its range. */
export function validCapacityValue(field: CapacityField, value: unknown): value is number {
  const spec: CapacityFieldSpec = CAPACITY_FIELDS[field];
  return Number.isInteger(value) && (value as number) >= spec.min && (value as number) <= spec.max;
}

/**
 * The effective limits: each field explicitly set (and valid) wins, the rest come from the preset.
 * An unknown or missing preset is `standard`.
 */
export function resolveCapacity(config: CapacityConfig | undefined): IsolatedCapacity {
  const preset =
    config?.preset !== undefined && CAPACITY_PRESETS.includes(config.preset)
      ? config.preset
      : DEFAULT_CAPACITY_PRESET;
  const resolved: Record<string, number | CapacityPreset> = { preset };
  for (const field of CAPACITY_FIELD_NAMES) {
    const value = config?.[field];
    resolved[field] = validCapacityValue(field, value)
      ? value
      : CAPACITY_FIELDS[field].presets[preset];
  }
  return resolved as IsolatedCapacity;
}

/** The standard preset, for code built without a config (tests, embedders). */
export const STANDARD_CAPACITY: IsolatedCapacity = resolveCapacity(undefined);

/** The dotted config paths of the hot capacity fields. */
export const CAPACITY_HOT_PATHS: readonly string[] = CAPACITY_FIELD_NAMES.filter(
  (field) => CAPACITY_FIELDS[field].hot,
).map((field) => `extensionHost.capacity.${field}`);

/**
 * Config paths whose invalid value fell back (to the preset, or to the field's default) since the
 * last {@link takeConfigFallbacks}, and unknown keys that were dropped. Written while the config is
 * parsed (startup and every hot reload) and drained by `KernelConfigService`, which logs them as
 * warnings. A diagnostic only: losing it changes no limit.
 */
const fallbacks = new Set<string>();

export function noteConfigFallback(path: string): void {
  if (fallbacks.size < 64) fallbacks.add(path);
}

export function takeConfigFallbacks(): string[] {
  const taken = [...fallbacks];
  fallbacks.clear();
  return taken;
}
