import {
  USAGE_COUNTER_MAX_OBSERVATIONS,
  type UsageCounterDay,
  type UsageCounterObservation,
  type UsageCounterProvider,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

export const usageCounterObservations = z
  .array(
    z.strictObject({
      day: z.iso.date(),
      metric: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
      unit: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
      count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      observedAt: z.iso.datetime().refine((time) => !/\.\d{4}/.test(time)),
    }),
  )
  .max(USAGE_COUNTER_MAX_OBSERVATIONS);

export class InvalidUsageCounterObservations extends Error {
  constructor() {
    super("Invalid usage counter observations");
  }
}

export function isUsageCounterProvider(impl: unknown): impl is UsageCounterProvider {
  return typeof (impl as UsageCounterProvider | null)?.readUsageCounters === "function";
}

/**
 * Reduces exact duplicates and keeps the newest observation per metric, unit and day.
 * Conflicting observations at the same time invalidate this source's report.
 */
export function readCounterObservations(
  input: unknown,
  days: readonly UsageCounterDay[],
  now: number,
): UsageCounterObservation[] | null {
  const parsed = usageCounterObservations.safeParse(input);
  if (!parsed.success) return null;

  const starts = new Map(days.map((d) => [d.day, Date.parse(d.from)]));
  const latest = new Map<string, UsageCounterObservation>();
  const seen = new Map<string, number>();
  for (const row of parsed.data) {
    const start = starts.get(row.day);
    const observed = Date.parse(row.observedAt);
    if (start === undefined || !Number.isFinite(observed) || observed < start || observed > now) {
      return null;
    }

    const identity = JSON.stringify([row.day, row.metric, row.unit]);
    const sampleKey = JSON.stringify([identity, observed]);
    const priorCount = seen.get(sampleKey);
    if (priorCount !== undefined && priorCount !== row.count) return null;
    seen.set(sampleKey, row.count);
    const prior = latest.get(identity);
    if (prior === undefined || Date.parse(prior.observedAt) < observed) {
      latest.set(identity, { ...row, observedAt: new Date(observed).toISOString() });
    }
  }
  return [...latest.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, row]) => row);
}
