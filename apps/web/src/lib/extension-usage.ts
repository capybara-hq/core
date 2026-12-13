import { apiFetch } from "./api";
import { type PagedArgs, pagedUrlOf } from "./paged-url";

export interface UsageRow {
  orgId: string;
  hour: string;
  plugin: string;
  busyLaneSeconds: number;
  invocations: number;
  streamFrames: number;
  netBytesOut: number;
  netBytesIn: number;
  brokerCallbacks: Record<string, number>;
}

export type UsageFilters = { orgId: string; to: string };
export const DAY_MS = 24 * 60 * 60 * 1000;
export const hourEnd = (now: number) => new Date(Math.floor(now / 3600000) * 3600000).toISOString();

export function usageUrl(search: URLSearchParams, now: number) {
  const { page, size, filters } = pagedUrlOf(search, { orgId: "", to: "" });
  const orgId =
    search.getAll("orgId").length === 1 && filters.orgId.length <= 100 ? filters.orgId : "";
  const end = Date.parse(filters.to);
  const to =
    search.getAll("to").length === 1 &&
    end <= now &&
    /^\d{4}-\d\d-\d\dT\d\d:00(?::00(?:\.0{1,3})?)?Z$/.test(filters.to) &&
    hourEnd(end).slice(0, 16) === filters.to.slice(0, 16)
      ? filters.to
      : "";
  return { page, size, filters: { orgId, to } };
}

export async function readUsage(
  { filters: { orgId, to }, page, size }: PagedArgs<UsageFilters>,
  signal: AbortSignal,
) {
  const query = new URLSearchParams({ orgId, to, page: String(page), size: String(size) });
  const report = await apiFetch<{
    orgId: string;
    from: string;
    to: string;
    page: number;
    size: number;
    items: UsageRow[];
    total: number;
  }>(`/api/v1/admin/overview/extension-usage?${query}`, { signal });
  return { ...report, totalCapped: false };
}
