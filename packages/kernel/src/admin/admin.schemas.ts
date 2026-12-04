import { z } from "zod";
import { externalDispositionBlockers } from "../erasure/external-evidence.js";
import { MAX_PASSWORD_LENGTH } from "../identity/login.js";
import { DEPLOYMENT_SETTINGS_PATCH } from "../identity/settings.js";
import { PageQueryFields } from "../infra/paging/paged-read.js";
import { ModelDisabledPatch, ModelProviderParams } from "../models/enablement.controller.js";
import { MODEL_PRICE_PUT } from "../models/prices.js";
import { PURPOSE_PUT } from "../models/purposes.js";
import type { RouteSchemas } from "../platform/route-schemas.js";

/** `GET /api/v1/admin/accounts`: page numbers without a snapshot (table pagination spec §2.3). */
export const AccountListQuery = z.object({ ...PageQueryFields });

export const CreateAccountBody = z.object({
  login: z.string().min(1).max(64),
  password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
  displayName: z.string().trim().min(1).max(100),
  email: z.email().max(254).optional(),
  superAdmin: z.boolean().optional(),
});

export const AccountParams = z.object({ accountId: z.string().min(1).max(100) });

export const AccountErasureBody = z.strictObject({ confirm: z.literal(true) });
export const ErasureWorkParams = z.object({ workId: z.uuid() });
export const ErasureDispositionBody = z.strictObject({
  blocker: z.enum(externalDispositionBlockers),
  reason: z.string().trim().min(1).max(500),
  evidence: z.string().trim().min(1).max(255),
});

export const UpdateAccountBody = z.object({
  /** A body sanity bound; a changed name must have at most 64 code points (the service checks). */
  displayName: z.string().trim().min(1).max(1000).optional(),
  status: z.enum(["active", "disabled"]).optional(),
  isSuperAdmin: z.boolean().optional(),
});

/** At least one key; `runConcurrencyOverrides` merges by org, a null value drops that org's. */
export const DeploymentSettingsBody = DEPLOYMENT_SETTINGS_PATCH.refine(
  (b) => Object.keys(b).length > 0,
  { message: "at least one setting is required" },
);

export const PurposeParams = z.object({ purpose: z.string().min(1).max(100) });

/**
 * `GET /api/v1/admin/orgs`: page numbers without a snapshot (spec §2.3) and a search (empty or
 * blank: no search).
 */
export const AdminOrgListQuery = z.object({
  q: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe("Only orgs whose name or slug contains this (case-insensitive)."),
  ...PageQueryFields,
});

/** `:orgId` of an admin route: any org, the super admin need not be a member. */
export const AdminOrgParams = z.object({ orgId: z.string().min(1).max(100) });

export const ADMIN_ROUTES: readonly RouteSchemas[] = [
  { route: "GET /api/v1/admin/accounts", query: AccountListQuery },
  { route: "POST /api/v1/admin/accounts", body: CreateAccountBody },
  {
    route: "PATCH /api/v1/admin/accounts/:accountId",
    params: AccountParams,
    body: UpdateAccountBody,
  },
  {
    route: "POST /api/v1/admin/accounts/:accountId/erasure",
    params: AccountParams,
    body: AccountErasureBody,
  },
  { route: "GET /api/v1/admin/account-erasures/:workId", params: ErasureWorkParams },
  { route: "GET /api/v1/admin/erasure-requests/:workId", params: ErasureWorkParams },
  {
    route: "POST /api/v1/admin/erasure-requests/:workId/external-disposition",
    params: ErasureWorkParams,
    body: ErasureDispositionBody,
  },
  { route: "GET /api/v1/admin/orgs", query: AdminOrgListQuery },
  // `:orgId` is the conversation's org for the operation, so never an operation field
  { route: "GET /api/v1/admin/orgs/:orgId/members" },
  { route: "GET /api/v1/admin/settings" },
  { route: "PUT /api/v1/admin/settings", body: DeploymentSettingsBody },
  { route: "GET /api/v1/admin/models" },
  {
    route: "PATCH /api/v1/admin/models/:provider/disabled",
    params: ModelProviderParams,
    body: ModelDisabledPatch,
  },
  { route: "GET /api/v1/admin/model-prices" },
  { route: "PUT /api/v1/admin/model-prices", body: MODEL_PRICE_PUT },
  { route: "GET /api/v1/admin/model-purposes" },
  { route: "PUT /api/v1/admin/model-purposes/:purpose", params: PurposeParams, body: PURPOSE_PUT },
];
