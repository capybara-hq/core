import { z } from "zod";
import type { RouteSchemas } from "../platform/route-schemas.js";
import { IanaTimeZone } from "../time-zone.js";
import { AdminOrgParams } from "./admin.schemas.js";

/** `GET /api/v1/admin/overview/usage`: the reader's zone; days are calendar days in it (spec §5.2). */
export const UsageQuery = z.object({
  tz: IanaTimeZone.describe(
    "The IANA time zone the days are counted in (the reader's zone), such as Asia/Shanghai.",
  ),
});

/** The organization is selected explicitly even when the caller belongs to another organization. */
export const UsageCountersQuery = UsageQuery.extend({
  organizationId: AdminOrgParams.shape.orgId,
}).strict();

/** The admin overview's read routes (admin overview spec §5.2). */
export const OVERVIEW_ROUTES: readonly RouteSchemas[] = [
  { route: "GET /api/v1/admin/overview" },
  { route: "GET /api/v1/admin/overview/attention" },
  { route: "GET /api/v1/admin/overview/health" },
  { route: "GET /api/v1/admin/overview/storage" },
  { route: "GET /api/v1/admin/overview/usage", query: UsageQuery },
  { route: "GET /api/v1/admin/overview/usage-counters", query: UsageCountersQuery },
];
