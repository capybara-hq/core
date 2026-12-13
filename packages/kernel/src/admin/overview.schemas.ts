import { z } from "zod";
import { PAGE_SIZES } from "../infra/paging/paged-read.js";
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
  orgId: AdminOrgParams.shape.orgId,
}).strict();

// HTTP supplies decimal text and Platform supplies numbers. Reject other coercible values.
const PageValue = z
  .union([
    z.number().int().positive(),
    z
      .string()
      .max(16)
      .regex(/^[1-9][0-9]*$/),
  ])
  .transform(Number)
  .refine(Number.isSafeInteger, "Expected a safe integer");

/** Pin all pages to the same 24 completed UTC hours. */
export const ExtensionUsageQuery = z.strictObject({
  orgId: AdminOrgParams.shape.orgId,
  to: z.iso
    .datetime()
    .max(24)
    .refine(
      (value) => /T\d{2}:00(?::00(?:\.0{1,3})?)?Z$/.test(value) && Date.parse(value) <= Date.now(),
      "Use a completed UTC hour boundary",
    )
    .describe("Exclusive UTC end of the 24-hour window, on the hour, no later than now."),
  page: PageValue.describe("Page number, starting at 1."),
  size: PageValue.refine(
    (size) => PAGE_SIZES.some((allowed) => size === allowed),
    "Use 20, 50 or 100 rows",
  ).describe("Rows per page, 20, 50 or 100."),
});

/** The admin overview's read routes (admin overview spec §5.2). */
export const OVERVIEW_ROUTES: readonly RouteSchemas[] = [
  { route: "GET /api/v1/admin/overview" },
  { route: "GET /api/v1/admin/overview/attention" },
  { route: "GET /api/v1/admin/overview/health" },
  { route: "GET /api/v1/admin/overview/storage" },
  { route: "GET /api/v1/admin/overview/usage", query: UsageQuery },
  { route: "GET /api/v1/admin/overview/extension-usage", query: ExtensionUsageQuery },
  { route: "GET /api/v1/admin/overview/usage-counters", query: UsageCountersQuery },
];
