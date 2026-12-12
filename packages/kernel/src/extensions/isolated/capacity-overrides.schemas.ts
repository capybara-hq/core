import { z } from "zod";
import { AdminOrgParams } from "../../admin/admin.schemas.js";
import { AdminExtensionNamePathParams } from "../../admin/extensions.schemas.js";
import { CAPACITY_FIELDS, CAPACITY_LANE_MODES } from "../../config/capacity-presets.js";
import type { RouteSchemas } from "../../platform/route-schemas.js";

export const CapacityParams = z.strictObject({
  name: AdminExtensionNamePathParams.shape.name.max(64),
});
export const OrgCapacityParams = CapacityParams.extend({ targetOrgId: AdminOrgParams.shape.orgId });

const laneClass = z.enum(["standard", "stream"]);
const laneCount = z.number().int().max(CAPACITY_FIELDS.servingLanes.max);
const lanes = laneCount.min(1);
const warmLanes = laneCount.min(0);
const weight = z.number().int().min(1).max(256);
const maxShare = z.number().positive().max(1);
const deploymentMode = z.enum(CAPACITY_LANE_MODES);
const orgMode = z.enum(["dedicated", "inherit"]);
const narrowingMode = z.literal("dedicated").nullable().optional();
/**
 * Lowers the concurrent upgraded connections (ctx.net.websocket / ctx.net.upgrade) the extension
 * holds for the organization on a replica. It never raises the cap: the kernel applies the lower
 * of it and `net.upgrades.perOrg` (and the other `net.upgrades` caps).
 */
const maxUpgrades = z.number().int().min(0).max(4_096);

export const DeploymentCapacityOverride = z.strictObject({
  laneClass: laneClass.optional(),
  maxLanesPerGroup: lanes.optional(),
  minWarmLanes: warmLanes.optional(),
  mode: deploymentMode.optional(),
});
export const OrgCapacityOverride = z.strictObject({
  weight: weight.optional(),
  maxShare: maxShare.optional(),
  mode: orgMode.optional(),
  maxUpgrades: maxUpgrades.optional(),
});

export const DeploymentCapacityPatch = z.strictObject({
  laneClass: laneClass.nullable().optional(),
  maxLanesPerGroup: lanes.nullable().optional(),
  minWarmLanes: warmLanes.nullable().optional(),
  mode: narrowingMode,
});
export const OrgCapacityPatch = z.strictObject({
  weight: weight.nullable().optional(),
  maxShare: maxShare.nullable().optional(),
  mode: narrowingMode,
  maxUpgrades: maxUpgrades.nullable().optional(),
});
export const DeploymentCapacityModeBody = z.strictObject({ mode: deploymentMode.nullable() });
export const OrgCapacityModeBody = z.strictObject({ mode: orgMode.nullable() });

export const CAPACITY_OVERRIDE_ROUTES: readonly RouteSchemas[] = [
  { route: "GET /api/v1/admin/extensions/:name/capacity", params: CapacityParams },
  {
    route: "PATCH /api/v1/admin/extensions/:name/capacity",
    params: CapacityParams,
    body: DeploymentCapacityPatch,
  },
  {
    route: "GET /api/v1/admin/extensions/:name/capacity/orgs/:targetOrgId",
    params: OrgCapacityParams,
  },
  {
    route: "PATCH /api/v1/admin/extensions/:name/capacity/orgs/:targetOrgId",
    params: OrgCapacityParams,
    body: OrgCapacityPatch,
  },
  {
    route: "PUT /api/v1/admin/extensions/:name/capacity/mode",
    params: CapacityParams,
    body: DeploymentCapacityModeBody,
  },
  {
    route: "PUT /api/v1/admin/extensions/:name/capacity/orgs/:targetOrgId/mode",
    params: OrgCapacityParams,
    body: OrgCapacityModeBody,
  },
];
