import { apiFetch } from "./api";

export interface UsageCounterObservation {
  day: string;
  metric: string;
  unit: string;
  count: number;
  observedAt: string;
}

export interface UsageCounterSource {
  extension: string;
  status: "ready" | "empty" | "unavailable" | "unsupported" | "invalid" | "timed_out";
  latestObservationAt: string | null;
  observations: UsageCounterObservation[];
}

export interface UsageCounterReport {
  orgId: string;
  tz: string;
  days: { day: string; from: string; to: string }[];
  computedAt: string;
  truncated: boolean;
  sources: UsageCounterSource[];
}

export function getUsageCounters(orgId: string, tz: string, signal: AbortSignal) {
  const query = new URLSearchParams({ organizationId: orgId, tz });
  return apiFetch<UsageCounterReport>(`/api/v1/admin/overview/usage-counters?${query}`, { signal });
}
