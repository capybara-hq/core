import { getUsageCounters } from "../usage-counters";
import { defineQuery } from "./define";
import { keys } from "./keys";

export const adminUsageCountersQuery = (orgId: string, tz: string) =>
  defineQuery({
    key: keys.deployment().adminUsageCounters(orgId, tz),
    fn: ({ signal }) => getUsageCounters(orgId, tz, signal),
    freshness: "live",
  });
