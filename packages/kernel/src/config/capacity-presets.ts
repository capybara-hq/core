/**
 * `extensionHost.capacity`: the isolated extension host's limits, by preset (isolation capacity
 * spec 2026-12-04, §3 "Configuration"; plan task 1.2c).
 *
 * `preset` picks every default; a field set explicitly wins over its preset value. An invalid value
 * (out of range, wrong type) falls back to the preset and never fails startup: the schema catches
 * it per field and records the path, and the extension host logs the fallback.
 *
 * Lane groups use a replica-local extension process ceiling and a separate group ceiling.
 * Class-sized ingress is shared across every lane and revision of an extension on the replica.
 *
 * Per-extension and per-org overrides (`extension_capacity_overrides`, plan task 2.2e) layer on top
 * of {@link resolveCapacity}'s result; they are not part of the deployment config.
 */

export const CAPACITY_PRESETS = ["dev", "standard", "large"] as const;
export type CapacityPreset = (typeof CAPACITY_PRESETS)[number];
export const DEFAULT_CAPACITY_PRESET: CapacityPreset = "standard";
export const CAPACITY_LANE_CLASSES = ["auto", "standard", "stream"] as const;
export type CapacityLaneClass = (typeof CAPACITY_LANE_CLASSES)[number];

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
    description: "Serving lanes one isolated extension may run across groups per replica",
    presets: { dev: 2, standard: 8, large: 16 },
  },
  maxLanesPerGroup: {
    min: 1,
    max: 64,
    hot: true,
    description: "Serving lanes for one revision, mode and org on a replica",
    presets: { dev: 2, standard: 8, large: 16 },
  },
  callsPerLane: {
    min: 1,
    max: 256,
    hot: false,
    description: "Concurrent unary calls admitted by one standard lane",
    presets: { dev: 16, standard: 16, large: 16 },
  },
  standardStreamsPerLane: {
    min: 1,
    max: 256,
    hot: false,
    description: "Concurrent streams admitted by one standard lane",
    presets: { dev: 16, standard: 16, large: 16 },
  },
  streamCallsPerLane: {
    min: 1,
    max: 256,
    hot: false,
    description: "Concurrent unary calls admitted by one stream lane",
    presets: { dev: 32, standard: 32, large: 32 },
  },
  streamStreamsPerLane: {
    min: 1,
    max: 1_024,
    hot: false,
    description: "Concurrent streams admitted by one stream lane",
    presets: { dev: 200, standard: 200, large: 200 },
  },
  scaleUpQueueMs: {
    min: 1,
    max: 60_000,
    hot: true,
    description: "Queue age in milliseconds that can trigger a lane start",
    presets: { dev: 50, standard: 50, large: 50 },
  },
  maxQueued: {
    min: 1,
    max: 65_536,
    hot: true,
    description:
      "Calls of one isolated extension that may wait for a lane per replica; beyond it a call is rejected as overloaded",
    presets: { dev: 64, standard: 1_024, large: 2_048 },
  },
  maxQueuedPerLane: {
    min: 1,
    max: 4_096,
    hot: true,
    description: "Calls that may wait for one revision, mode and org group per replica",
    presets: { dev: 256, standard: 256, large: 256 },
  },
  maxQueuedPerOrg: {
    min: 1,
    max: 4_096,
    hot: true,
    description:
      "Maximum calls per org, isolated extension and replica in each of two separate queues, one for serving lanes and one for policy checks awaiting release during an upgrade freeze",
    presets: { dev: 256, standard: 256, large: 256 },
  },
  maxQueuedPerPrincipal: {
    min: 1,
    max: 4_096,
    hot: true,
    description: "Calls of one principal that may wait per isolated extension and replica",
    presets: { dev: 32, standard: 32, large: 32 },
  },
  maxUnaryPerPrincipal: {
    min: 1,
    max: 1_024,
    hot: true,
    description: "Unary calls reserved by one principal per isolated extension and replica",
    presets: { dev: 8, standard: 8, large: 8 },
  },
  maxUnaryPerPrincipalLanePercent: {
    min: 1,
    max: 100,
    hot: true,
    description: "Maximum percentage of a lane's unary slots for one principal while another waits",
    presets: { dev: 50, standard: 50, large: 50 },
  },
  maxStreamsPerPrincipal: {
    min: 1,
    max: 4_096,
    hot: true,
    description: "Streams reserved by one principal per isolated extension and replica",
    presets: { dev: 16, standard: 16, large: 16 },
  },
  maxQueueWaitMs: {
    min: 100,
    max: 120_000,
    hot: true,
    description:
      "Milliseconds a call waits for a serving lane before it is rejected as overloaded (also the lane initialize timeout)",
    presets: { dev: 10_000, standard: 10_000, large: 10_000 },
  },
  callbackLoopTargetPercent: {
    min: 1,
    max: 100,
    hot: true,
    description:
      "Event-loop utilization percentage above which a replica rate-limits brokered isolated callbacks and splits them fairly between principals",
    presets: { dev: 60, standard: 60, large: 60 },
  },
  callbacksPerPrincipal: {
    min: 1,
    max: 1_024,
    hot: true,
    description:
      "Brokered callback permits of one principal per isolated extension and replica, at any event-loop utilization: a callback within them waits for a full extension instead of being refused; beyond them a principal may borrow as many again (at most half the extension's 32 callbacks per replica, stream reads included) while no other principal waits, otherwise its callbacks wait and a released one goes to the next waiting principal in turn; stream reads take no permit",
    presets: { dev: 8, standard: 8, large: 8 },
  },
  adaptiveCapLoopTargetPercent: {
    min: 1,
    max: 100,
    hot: true,
    description:
      "Event-loop utilization percentage above which a replica lowers the in-flight cap of the principal holding most of an isolated extension's calls",
    presets: { dev: 40, standard: 40, large: 40 },
  },
  preflightsPerOrg: {
    min: 1,
    max: 1_024,
    hot: true,
    description:
      "Calls of one org (or the deployment) that may resolve config and check their grant at once per extension and replica",
    presets: { dev: 8, standard: 8, large: 16 },
  },
  controlLanes: {
    min: 1,
    max: 2,
    hot: true,
    description: "Ephemeral setup-check lanes each isolated extension may run at once per replica",
    presets: { dev: 2, standard: 2, large: 2 },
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
    description: "Milliseconds a setup check waits for a control lane before it is rejected",
    presets: { dev: 10_000, standard: 10_000, large: 10_000 },
  },
  startsPerSecond: {
    min: 1,
    max: 1_000,
    hot: true,
    description: "Serving lane starts per second per extension and replica",
    presets: { dev: 4, standard: 8, large: 8 },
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
      "Shared RPC frames per second per extension and replica at the standard class rate; stream traffic draws on the same ledger at four times the rate",
    presets: { dev: 5_000, standard: 5_000, large: 5_000 },
  },
  ingressBytesPerSecond: {
    min: 65_536,
    max: 1_073_741_824,
    hot: true,
    description:
      "Shared RPC bytes per second per extension and replica at the standard class rate; stream traffic draws on the same ledger at four times the rate",
    presets: { dev: 16 * MIB, standard: 16 * MIB, large: 16 * MIB },
  },
  idleReapMs: {
    min: 1_000,
    max: 3_600_000,
    hot: true,
    description: "Milliseconds a serving lane stays up without calls before it is stopped",
    presets: { dev: 30_000, standard: 120_000, large: 120_000 },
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
  backendsPerLogin: {
    min: 1,
    max: 64,
    hot: true,
    description:
      "PostgreSQL backends each replica keeps for one isolated extension login: its transactions share them (transaction pooling), and a revision draining during an upgrade shares them with its successor; size the login's connection limit to replicas × this value plus the in-process pool and 3 (migration, relay, a credential rotation's probe)",
    presets: { dev: 2, standard: 4, large: 8 },
  },
  backendIdleMs: {
    min: 1_000,
    max: 600_000,
    hot: true,
    description:
      "Milliseconds an idle multiplexer backend of an isolated extension login stays open before it is closed",
    presets: { dev: 10_000, standard: 10_000, large: 10_000 },
  },
} as const satisfies Record<string, CapacityFieldSpec>;

export const CAPACITY_LANE_MODES = ["dedicated", "auto"] as const;

export type CapacityField = keyof typeof CAPACITY_FIELDS;
export const CAPACITY_FIELD_NAMES = Object.keys(CAPACITY_FIELDS) as CapacityField[];

/** The resolved limits: every field has a value. */
export type IsolatedCapacity = {
  readonly preset: CapacityPreset;
  readonly laneClass: CapacityLaneClass;
} & {
  readonly [K in CapacityField]: number;
};

/** The parsed config object: fields left out (or invalid) are undefined. */
export type CapacityConfig = {
  preset?: CapacityPreset | undefined;
  laneClass?: CapacityLaneClass | undefined;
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
  const laneClass =
    config?.laneClass && CAPACITY_LANE_CLASSES.includes(config.laneClass)
      ? config.laneClass
      : "auto";
  const resolved: Record<string, number | CapacityPreset | CapacityLaneClass> = {
    preset,
    laneClass,
  };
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
