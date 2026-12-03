import type { UsagePurpose } from "@capybara-hq/plugin-sdk";
import { type Meter, metrics } from "@opentelemetry/api";

export const KERNEL_METER = "capybara.kernel";
export const kernelMeter = (): Meter => metrics.getMeter(KERNEL_METER);

function instruments(meter: Meter) {
  return {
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
  };
}

let cached: { meter: Meter; instruments: ReturnType<typeof instruments> } | undefined;
function counters() {
  const meter = kernelMeter();
  if (cached?.meter !== meter) cached = { meter, instruments: instruments(meter) };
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

export function recordThrottle(
  policy: "default" | "route" | "credential",
  outcome: "allowed" | "limited" | "unavailable",
): void {
  counters().throttles.add(1, { policy, outcome });
}
