import type { UsagePurpose } from "@capybara-hq/plugin-sdk";
import { type Meter, metrics } from "@opentelemetry/api";

export const KERNEL_METER = "capybara.kernel";
export const kernelMeter = (): Meter => metrics.getMeter(KERNEL_METER);

function instruments(meter: Meter) {
  return {
    channelFailures: meter.createCounter("capybara.channel.connection_failures", {
      unit: "{failure}",
      description: "Gateway connection and inbound event faults by fixed reason",
    }),
    networkRepublishes: meter.createCounter("capybara.device.network_republishes", {
      description: "Device network republications after a refused shared call",
      unit: "{republication}",
    }),
    orphanExpiryFailures: meter.createCounter("capybara.device.orphan_expiry_failures", {
      description: "Failed batches of expired device orphan candidates",
      unit: "{batch}",
    }),
    runs: meter.createCounter("capybara.run.transitions", {
      description: "Committed run starts and terminal outcomes",
      unit: "{run}",
    }),
    tokens: meter.createCounter("capybara.model.tokens", {
      description: "Tokens reported by model provider attempts",
      unit: "{token}",
    }),
    duration: meter.createHistogram("capybara.model.attempt.duration", {
      description: "Time spent in one admitted model provider attempt",
      unit: "s",
    }),
    throttles: meter.createCounter("capybara.http.throttle", {
      description: "HTTP throttler decisions by policy",
      unit: "{decision}",
    }),
    upgradesOpen: meter.createUpDownCounter("capybara.extension.net.upgrades_open", {
      description:
        "Open upgraded connections of in-process extensions (ctx.net) by plugin and kind",
      unit: "{connection}",
    }),
    upgradeCloses: meter.createCounter("capybara.extension.net.upgrade_closes", {
      description:
        "Closed upgraded connections of in-process extensions by plugin, kind and reason",
      unit: "{connection}",
    }),
    poolWait: meter.createHistogram("capybara.extension.net.pool_wait_seconds", {
      advice: {
        explicitBucketBoundaries: [0, 0.001, 0.005, 0.01, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 30],
      },
      description: "Serving fetch pool wait through request start, zero for immediate admission",
      unit: "s",
    }),
    netBytes: observeNetBytes(meter),
    effectsParked: meter.createCounter("capybara.extension.effects.parked", {
      description:
        "Owed extension effects parked for a super admin redrive, by reason: retries exhausted, an unverifiable handoff, or a grant that stayed unconfirmed past its limit",
      unit: "{effect}",
    }),
    routeRejections: meter.createCounter("capybara.extension.route.rejections", {
      description: "Extension route requests refused by their rate, concurrency or availability",
      unit: "{request}",
    }),
  };
}

/**
 * Egress bytes by plugin and direction, read when the metric is collected. Every ctx.net request
 * adds to it, and a synchronous counter would hash its attributes on each add; here an add is a
 * sum in a map whose size is bounded by the installed plugins times two directions.
 */
const netBytesTotals = new Map<
  string,
  { plugin: string; direction: "in" | "out"; bytes: number }
>();

function observeNetBytes(meter: Meter) {
  const counter = meter.createObservableCounter("capybara.extension.net.bytes", {
    description:
      "Bytes in-process extensions moved through ctx.net (fetch bodies and upgraded connections) by plugin and direction",
    unit: "By",
  });
  counter.addCallback((result) => {
    for (const { plugin, direction, bytes } of netBytesTotals.values()) {
      result.observe(bytes, { plugin, direction });
    }
  });
  return counter;
}

let cached: { meter: Meter; instruments: ReturnType<typeof instruments> } | undefined;
function counters() {
  const meter = kernelMeter();
  if (cached?.meter !== meter) {
    // a new meter (provider) counts from zero, as a synchronous counter would
    netBytesTotals.clear();
    cached = { meter, instruments: instruments(meter) };
  }
  return cached.instruments;
}

type Purpose = UsagePurpose | "eval";
type ModelKind = "chat" | "embedding" | "image_generation";
type AttemptOutcome = "completed" | "failed" | "aborted";
type TokenUsage = {
  inputTokens: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

/** One republication of a device's network after a refused shared call (#2312 C4b). */
export function recordNetworkRepublish(outcome: "restored" | "failed"): void {
  counters().networkRepublishes.add(1, { outcome });
}

export function recordOrphanExpiryFailure(): void {
  counters().orphanExpiryFailures.add(1);
}

export function recordRun(outcome: "started" | "completed" | "failed" | "aborted"): void {
  counters().runs.add(1, { outcome });
}

export function recordModelAttempt(
  kind: ModelKind,
  purpose: Purpose,
  elapsedSeconds: number,
  outcome: AttemptOutcome,
): void {
  counters().duration.record(elapsedSeconds, { kind, purpose, outcome });
}

export function recordModelTokens(
  kind: ModelKind,
  purpose: Purpose,
  usage: TokenUsage | undefined,
): void {
  if (typeof usage !== "object" || usage === null) return;
  const counts = {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cache_read: usage.cacheReadTokens,
    cache_write: usage.cacheWriteTokens,
  };
  for (const [token_class, count] of Object.entries(counts)) {
    if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) {
      counters().tokens.add(count, { kind, purpose, token_class });
    }
  }
}

/**
 * An extension route refused a request (plan task 3.2b): `route` is the declared `METHOD path`,
 * so the label set is bounded by the reviewed declarations.
 */
export function recordRouteRejection(
  plugin: string,
  route: string,
  reason: "rate" | "concurrency" | "unavailable",
): void {
  counters().routeRejections.add(1, { plugin, route, reason });
}

/** An owed extension effect was parked (dead-lettered) by the handoff relay. */
export function recordEffectParked(reason: "exhausted" | "invalid" | "grant_unconfirmed"): void {
  counters().effectsParked.add(1, { reason });
}

export function recordThrottle(
  policy: "default" | "route" | "credential",
  outcome: "allowed" | "limited" | "unavailable",
): void {
  counters().throttles.add(1, { policy, outcome });
}

/** The kind of an upgraded `ctx.net` connection. */
export type UpgradeKind = "websocket" | "upgrade";
/**
 * Why an upgraded connection closed: by the extension (`caller`), the server (`peer`), a
 * revocation, the instance's retirement or the kernel's shutdown (`retired`), the idle timeout,
 * a message too large (`too_big`), a byte or duration ceiling (`limit`), or an error.
 */
export type UpgradeCloseReason =
  | "caller"
  | "peer"
  | "revoked"
  | "retired"
  | "idle"
  | "too_big"
  | "limit"
  | "error";

export function recordUpgradeOpened(plugin: string, kind: UpgradeKind): void {
  counters().upgradesOpen.add(1, { plugin, kind });
}

export function recordUpgradeClosed(
  plugin: string,
  kind: UpgradeKind,
  reason: UpgradeCloseReason,
): void {
  counters().upgradesOpen.add(-1, { plugin, kind });
  counters().upgradeCloses.add(1, { plugin, kind, reason });
}

export function recordExtensionNetBytes(
  plugin: string,
  direction: "in" | "out",
  bytes: number,
): void {
  if (!(bytes > 0)) return;
  counters();
  const key = `${direction}:${plugin}`;
  const total = netBytesTotals.get(key);
  if (total) total.bytes += bytes;
  else netBytesTotals.set(key, { plugin, direction, bytes });
}

export function recordExtensionPoolWait(plugin: string, queued: boolean, seconds: number): void {
  counters().poolWait.record(seconds, { plugin, queued });
}

export function recordChannelFailure(message: string) {
  const reason =
    /^(?:event_refused_(?:secret_echo|decrypt|shape)|socket_(?:host_unrecognized|destination_invalid|grant_refused|discovery_failed|response_invalid|vendor_error_(?:[1-5]xx|other)|dial_failed|frame_invalid|closed|unknown_frame|address_unpinned))$/.test(
      message,
    )
      ? message
      : "other";
  counters().channelFailures.add(1, { reason });
}
