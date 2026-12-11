import type { HookCall, UsageReportPayload } from "./hooks.js";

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
  /** The organization whose observations the kernel authorized this request to read. */
  orgId: string;
  /** The IANA zone used to construct the requested calendar days. */
  tz: string;
  /** The requested calendar days, up to seven. */
  days: readonly UsageCounterDay[];
  /** The extension's effective deployment config for this organization. */
  config: unknown;
  /** Aborts at the read deadline or when the registration is withdrawn. */
  signal: AbortSignal;
}

/** One observed count for a metric and requested day. Use one unit per metric and day. Omit days with no observation. */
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
 * A provider opts in to usage reporting by implementing `readUsageCounters` on its counter@1
 * registration and returns observations for the requested organization and days. These figures
 * are separate from model usage and billing.
 */
export interface UsageCounterProvider {
  readUsageCounters(request: UsageCounterRequest): Promise<readonly UsageCounterObservation[]>;
}

/** Receives an approved usage.report subscription through durable, at-least-once delivery. */
export interface UsageCounterReporter {
  /** Use payload.eventId as the idempotency key. */
  report(payload: UsageReportPayload, signal: AbortSignal, call: HookCall): Promise<void>;
}

/** The methods a counter@1 registration may offer (see {@link CounterProvider}). */
export const COUNTER_PROVIDER_METHODS = Object.freeze([
  "readUsageCounters",
  "report",
  "configured",
] as const);

/**
 * What a counter@1 extension provides (`ctx.provide("counter@1", provider)`): at least one of
 * `readUsageCounters` (the admin overview's usage counters) and `report` (`usage.report`
 * delivery, with that hook's permission), and optionally `configured`.
 *
 * The provider object may carry only these three functions, its prototype chain included: keep
 * helper functions outside the object (module functions or closures), and do not offer methods for
 * other extensions to call. The kernel cannot tell a helper from a custom method, so on the
 * isolated tier any other function fails the registration (`contract_refused`) when the revision
 * activates, rather than going silently unserved later. Catalog 11 places a counter isolated on a
 * host with isolation, and once its full access is retired it cannot run in process again without
 * a new revision.
 */
export interface CounterProvider
  extends Partial<UsageCounterProvider>,
    Partial<UsageCounterReporter> {
  /**
   * False when this org's effective config lacks what the counter needs: the overview then reads
   * no observations from it. A pure function of the config (no requests); in isolation, secret
   * fields arrive only as presence flags (`credentialPresent`), never their values. In process the
   * kernel also passes the org id as a third argument; ignore it.
   */
  configured?(
    config: unknown,
    credentialPresent?: Readonly<Record<string, boolean>>,
  ): boolean | Promise<boolean>;
}
