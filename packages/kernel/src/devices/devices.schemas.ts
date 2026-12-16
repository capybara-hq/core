import type { RouteSchemas } from "../platform/route-schemas.js";
import {
  DeviceCreateBody,
  DeviceParams,
  DevicePatchBody,
  DevicePrivateHostParams,
  DeviceProjectAddBody,
  DeviceProjectFilesQuery,
  DeviceProjectParams,
} from "./dto.js";

/**
 * The devices routes the Platform operations mirror (`check:platform-ops` keys). `PATCH /devices/:id`
 * ({@link DevicePatchBody}) exposes only the name through `devices.rename`.
 */
export const DEVICE_ROUTES: readonly RouteSchemas[] = [
  { route: "GET /api/v1/orgs/:orgId/devices" },
  { route: "POST /api/v1/orgs/:orgId/devices", body: DeviceCreateBody },
  { route: "GET /api/v1/orgs/:orgId/devices/:id", params: DeviceParams },
  {
    route: "PATCH /api/v1/orgs/:orgId/devices/:id",
    params: DeviceParams,
    body: DevicePatchBody,
  },
  { route: "DELETE /api/v1/orgs/:orgId/devices/:id", params: DeviceParams },
  { route: "POST /api/v1/orgs/:orgId/devices/:id/files/reset", params: DeviceParams },
  { route: "GET /api/v1/orgs/:orgId/devices/:id/projects", params: DeviceParams },
  { route: "GET /api/v1/orgs/:orgId/devices/:id/projects/candidates", params: DeviceParams },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/projects",
    params: DeviceParams,
    body: DeviceProjectAddBody,
  },
  { route: "DELETE /api/v1/orgs/:orgId/devices/:id/projects/:name", params: DeviceProjectParams },
  {
    route: "GET /api/v1/orgs/:orgId/devices/:id/projects/:name/files",
    params: DeviceProjectParams,
    query: DeviceProjectFilesQuery,
  },
  { route: "GET /api/v1/orgs/:orgId/devices/:id/private-hosts", params: DeviceParams },
  {
    route: "DELETE /api/v1/orgs/:orgId/devices/:id/private-hosts/:hostId",
    params: DevicePrivateHostParams,
  },
];
