/** The extension point for read-only, extension-supplied usage counts. */
export const USAGE_COUNTER_EXTENSION_POINT = "counter@1";

/** Maximum observations accepted from one source in a report. */
export const USAGE_COUNTER_MAX_OBSERVATIONS = 128;

/** An authorized calendar day in the report's zone, bounded by UTC timestamps. */
export interface UsageCounterDay {
  /** YYYY-MM-DD in the report's time zone. */
  day: string;
  from: string;
  /** Exclusive end of the day. */
  to: string;
}

export interface UsageCounterRequest {
  orgId: string;
  tz: string;
  days: readonly UsageCounterDay[];
  /** The extension's effective deployment config for this organization. */
  config: unknown;
  signal: AbortSignal;
}

/** One observed count for a metric, unit and requested day. Omit days with no observation. */
export interface UsageCounterObservation {
  day: string;
  /** Stable lowercase ASCII identifier, at most 64 characters. */
  metric: string;
  /** Stable lowercase ASCII identifier such as count, bytes or milliseconds, at most 32 characters. */
  unit: string;
  /** Non-negative safe integer. */
  count: number;
  /** ISO 8601 UTC timestamp at which the source observed this value, to millisecond precision. */
  observedAt: string;
}

/**
 * A reporting provider opts in by implementing this method on its counter@1 registration.
 * It returns observed counts for the requested organization and days. These figures are
 * separate from model usage and billing.
 */
export interface UsageCounterProvider {
  readUsageCounters(request: UsageCounterRequest): Promise<readonly UsageCounterObservation[]>;
}
