import { secret, validateAllowHost } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { RouteSchemas } from "../platform/route-schemas.js";
import { CredentialValue } from "../tools/connectors.schemas.js";
import { decodeModelId, ENABLE_SUBJECT_ID_MAX, ENABLE_TARGET_KINDS } from "./enable-targets.js";

export const CatalogRequestBody = z
  .object({
    kind: z.enum(["access", "enable"]),
    note: z.string().max(1000).optional(),
  })
  .strict();

/**
 * What a member points at in a picker (org-usable spec "Members and guests"): a plugin (its
 * catalog item id), an extension (its name), a platform skill, agent template or connector
 * template (its component id), an org connector (its id) or a model (the canonical JSON tuple
 * `["<provider>","<model>"]`, `encodeModelId` in enable-targets.ts).
 */
export const EnableRequestSubject = z
  .object({
    kind: z.enum(ENABLE_TARGET_KINDS),
    id: z.string().min(1).max(ENABLE_SUBJECT_ID_MAX),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.kind === "model" && decodeModelId(s.id) === null) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: 'A model id is the JSON array ["<provider>","<model>"] with no spaces',
      });
    }
  });

/**
 * A member asks the org admins to turn on what a picker subject needs
 * (`POST /api/v1/orgs/:orgId/catalog-requests/enable`, Platform `plugins.request-enable`): the
 * kernel resolves the owning switch; an optional note says why.
 */
export const EnableRequestBody = z
  .object({ subject: EnableRequestSubject, note: z.string().max(1000).optional() })
  .strict();

/** The most hosts one network request asks for. */
export const NETWORK_REQUEST_HOSTS_MAX = 20;

/**
 * A member asks the org admins to allow hosts in the org's sandbox egress (network ask-to-allow
 * spec §5.3): exact hosts (no wildcard), lowercased, each passing `validateAllowHost`; the
 * conversation and agent the blocked command ran in, for the admins' context.
 */
export const NetworkRequestBody = z
  .object({
    hosts: z
      .array(
        z
          .string()
          .max(253)
          .transform((h) => h.trim().toLowerCase())
          .superRefine((h, ctx) => {
            if (h.startsWith("*.")) {
              ctx.addIssue({
                code: "custom",
                message: `${h}: ask for an exact host, not a wildcard`,
              });
              return;
            }
            for (const message of validateAllowHost(h)) {
              ctx.addIssue({ code: "custom", message: `${h}: ${message}` });
            }
          }),
      )
      .min(1)
      .max(NETWORK_REQUEST_HOSTS_MAX),
    note: z.string().max(500).optional(),
    conversationId: z.string().min(1).max(100).optional(),
    agentId: z.string().min(1).max(100).optional(),
  })
  .strict();

/** An org admin's request for a marketplace entry not in the catalog yet. */
export const CatalogMarketplaceRequestBody = z
  .object({
    marketplaceId: z.string().min(1).max(100),
    name: z.string().min(1).max(214),
    version: z.string().min(1).max(256),
    note: z.string().max(1000).optional(),
  })
  .strict();

/**
 * One connector template's input for one more connector from it (C30): name, slug, endpoint,
 * credential or OAuth client. The credential and the client secret are secrets (`secret()` meta, ruling R2): a Platform
 * operation never takes them as params; the person enters them in a secure input request.
 */
export const CatalogConnectorInput = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    slug: z.string().max(24).optional(),
    endpoint: z.record(z.string(), z.unknown()).optional(),
    credential: CredentialValue.optional(),
    client: z
      .object({
        clientId: z.string().min(1).max(500),
        clientSecret: secret(z.string().min(1).max(4000)).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * The org install body: the connector templates the org chose to switch on (`templatesOn`: exactly
 * these are on after the install and make connectors, the plugin's other templates are switched off
 * in the org and stay available on the connectors page; absent: the templates on in the org now).
 * No connector input (plugin pages spec §5.2.2): a template that needs an org credential or OAuth
 * client becomes a `needs_config` connector. No version: an org installs the platform version
 * (one per deployment, ruling P2-17).
 */
export const OrgPluginInstallBody = z
  .object({
    templatesOn: z.array(z.string().min(1).max(100)).max(50).optional(),
  })
  .strict();

/**
 * `POST …/connector-templates/:templateId/connectors` (ruling P4-T6-8): one more connector from a
 * platform connector template, its name and an install's connector input (`config`).
 */
export const OrgTemplateConnectorSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    config: CatalogConnectorInput.omit({ name: true }),
  })
  .strict();

/** `:templateId` of the template connector route (`@Param`). */
export const ConnectorTemplatePathParams = z.object({ templateId: z.string().min(1) });

/** The switch body: on (with the install choice), or off (with the preview's hash to confirm). */
export const OrgPluginSwitchBody = z
  .object({
    enabled: z.boolean(),
    inputs: OrgPluginInstallBody.optional(),
    confirm: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();

/** `:itemId` as the routes take it (`@Param`). */
export const CatalogItemPathParams = z.object({ itemId: z.string().min(1) });

/** `:itemId` / `:guideId` of the guide route (`@Param`). */
export const CatalogGuidePathParams = CatalogItemPathParams.extend({
  guideId: z.string().min(1).max(64),
});

/** `:installId` as the uninstall route takes it (`@Param`). */
export const PluginInstallPathParams = z.object({ installId: z.string().min(1) });

/** The super admin's request list filter. */
export const CatalogRequestsListQuery = z.object({
  status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
});

/**
 * `GET catalog/:itemId/guides/:guideId` (spec 2026-11-09-setup-guides-v2-design.md §7.2): the mode
 * and audience to render (the place's, checked by the service), the document language, and the
 * target: a channel connection or the name typed so far on 新建渠道 (`channel-connection`), a
 * connector made from the template and which of the guide's templates to render for
 * (`connector-template`; a guide may cover several).
 */
export const CatalogGuideQuery = z
  .object({
    mode: z.string().min(1).max(64).optional(),
    audience: z.enum(["admin", "member"]).optional(),
    locale: z.enum(["en", "zh"]).optional(),
    connectionId: z.string().min(1).max(100).optional(),
    name: z.string().max(100).optional(),
    connectorId: z.string().min(1).max(100).optional(),
    templateId: z.string().min(1).max(64).optional(),
  })
  .strict();

export const ORG_CATALOG_ROUTES: readonly RouteSchemas[] = [
  { route: "GET /api/v1/orgs/:orgId/catalog" },
  { route: "GET /api/v1/orgs/:orgId/catalog/:itemId", params: CatalogItemPathParams },
  {
    route: "GET /api/v1/orgs/:orgId/catalog/:itemId/guides/:guideId",
    params: CatalogGuidePathParams,
    query: CatalogGuideQuery,
  },
  {
    route: "POST /api/v1/orgs/:orgId/catalog/:itemId/requests",
    params: CatalogItemPathParams,
    body: CatalogRequestBody,
  },
  { route: "POST /api/v1/orgs/:orgId/marketplace-requests", body: CatalogMarketplaceRequestBody },
  { route: "POST /api/v1/orgs/:orgId/catalog-requests/enable", body: EnableRequestBody },
  {
    route: "POST /api/v1/orgs/:orgId/catalog/:itemId/install",
    params: CatalogItemPathParams,
    body: OrgPluginInstallBody,
  },
  {
    route: "POST /api/v1/orgs/:orgId/connector-templates/:templateId/connectors",
    params: ConnectorTemplatePathParams,
    body: OrgTemplateConnectorSchema,
  },
  {
    route: "PUT /api/v1/orgs/:orgId/catalog/:itemId/switch",
    params: CatalogItemPathParams,
    body: OrgPluginSwitchBody,
  },
  { route: "GET /api/v1/orgs/:orgId/plugin-installs" },
  {
    route: "DELETE /api/v1/orgs/:orgId/plugin-installs/:installId",
    params: PluginInstallPathParams,
  },
  { route: "GET /api/v1/admin/catalog/requests", query: CatalogRequestsListQuery },
];
