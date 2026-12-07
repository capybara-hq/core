import { z } from "zod";
import type { RouteSchemas } from "../platform/route-schemas.js";

export const CapabilityPointParams = z.object({ point: z.string().min(1).max(100) });
export const CapabilityProviderParams = CapabilityPointParams.extend({
  extension: z.string().min(1).max(214),
});
export const CapabilityAvailabilityBody = z.strictObject({ enabled: z.boolean() });

export const CAPABILITY_AVAILABILITY_ROUTES: readonly RouteSchemas[] = [
  { route: "GET /api/v1/admin/capability-availability/:point", params: CapabilityPointParams },
  {
    route: "GET /api/v1/orgs/:orgId/capability-availability/:point",
    params: CapabilityPointParams,
  },
  {
    route: "PUT /api/v1/admin/capability-availability/:point/:extension",
    params: CapabilityProviderParams,
    body: CapabilityAvailabilityBody,
  },
  {
    route: "PUT /api/v1/orgs/:orgId/capability-availability/:point/:extension",
    params: CapabilityProviderParams,
    body: CapabilityAvailabilityBody,
  },
];
