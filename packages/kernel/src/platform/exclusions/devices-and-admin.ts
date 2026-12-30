import type { Exclusion } from "./types.js";

/** Device, platform admin, extension admin, setup, health, and catalog route exclusions. */
export const DEVICES_AND_ADMIN_EXCLUSIONS: readonly Exclusion[] = [
  {
    route: "GET /api/v1/orgs/:orgId/devices/:id/local-restart",
    category: "human-only",
    reason: "Restart evidence and decisions require the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/local-restart/prepare",
    category: "human-only",
    reason: "Restart evidence and decisions require the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/local-restart/check",
    category: "human-only",
    reason: "Restart evidence and decisions require the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/local-restart/recheck",
    category: "human-only",
    reason: "Restart evidence and decisions require the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/local-restart/abandon",
    category: "human-only",
    reason: "Restart evidence and decisions require the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/local-restart/review",
    category: "human-only",
    reason: "Restart evidence and decisions require the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/local-restart/confirm",
    category: "human-only",
    reason: "Restart evidence and decisions require the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/local-restart/cancel",
    category: "human-only",
    reason: "Restart evidence and decisions require the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/machines/:machineId/revoke",
    category: "human-only",
    reason: "The owner or an org admin signs a specific machine out.",
  },
  {
    route: "GET /api/v1/orgs/:orgId/devices/:id/delegations",
    category: "human-only",
    reason: "Human security consent requires the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/delegations",
    category: "human-only",
    reason: "Human security consent requires the device owner in an interactive session.",
  },
  {
    route: "DELETE /api/v1/orgs/:orgId/devices/:id/delegations/:delegationId",
    category: "human-only",
    reason: "Human security consent requires the device owner in an interactive session.",
  },
  {
    route: "GET /api/v1/orgs/:orgId/devices/:id/host-decisions",
    category: "human-only",
    reason: "Only the device owner can review pending host service starts.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/host-decisions",
    category: "human-only",
    reason: "Only the device owner can review pending host service starts.",
  },
  {
    route: "GET /api/v1/orgs/:orgId/devices/:id/machine-consents",
    category: "human-only",
    reason: "Human security consent requires the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/machine-consents",
    category: "human-only",
    reason: "Human security consent requires the device owner in an interactive session.",
  },
  {
    route: "DELETE /api/v1/orgs/:orgId/devices/:id/machine-consents",
    category: "human-only",
    reason: "Human security consent requires the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/lower-ceiling",
    category: "human-only",
    reason: "Human security consent requires the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/retire-old-work",
    category: "human-only",
    reason: "Human security consent requires the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/devices/:id/projects/confirm",
    category: "human-only",
    reason: "Human security consent requires the device owner in an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/connectors",
    category: "human-only",
    reason:
      "A custom connector's endpoint decides where it sends requests, so creating one widens the org's egress, which only a person does in the web install wizard (#1519); connectors.preview reads the endpoint and hands the person the wizard prefilled",
  },
  {
    route: "PUT /api/v1/admin/extension-points/:point/default",
    category: "human-only",
    reason: "Changing the fallback provider for every organization requires a super admin session",
  },
  {
    route: "PUT /api/v1/admin/capability-availability/:point/:extension",
    category: "human-only",
    reason: "Changing which providers can run requires a super admin session.",
  },
  {
    route: "PUT /api/v1/orgs/:orgId/capability-availability/:point/:extension",
    category: "human-only",
    reason: "Provider switches change what the org can execute and require an org admin session",
  },
  {
    route: "POST /api/v1/admin/accounts/:accountId/erasure",
    category: "human-only",
    reason:
      "A super admin confirms irreversible erasure in a human session. The account operation opens the confirmation page.",
  },
  {
    route: "GET /api/v1/admin/account-erasures/:workId",
    category: "human-only",
    reason: "Only a signed-in super admin can view the receipt linked from status.",
  },
  {
    route: "GET /api/v1/admin/erasure-requests/:workId",
    category: "human-only",
    reason: "Only a super admin using a web session reads the erasure receipt.",
  },
  {
    route: "POST /api/v1/admin/erasure-requests/:workId/external-disposition",
    category: "human-only",
    reason:
      "A super admin verifies the current erasure blocker and records evidence in a human session. The Platform operation opens the receipt.",
  },
  // extensions-admin
  {
    route: "PUT /api/v1/admin/extensions/:name/capacity/mode",
    category: "human-only",
    reason: "Changes the process isolation boundary between orgs",
  },
  {
    route: "PUT /api/v1/admin/extensions/:name/capacity/orgs/:targetOrgId/mode",
    category: "human-only",
    reason: "Changes the process isolation boundary between orgs",
  },
  {
    route: "GET /api/v1/admin/extensions/:name/org-overrides",
    category: "secret",
    reason:
      "Delivers other orgs' config copies of an extension (which differ, which secrets each holds) to the super admin's browser; an agent works in its own org",
  },
  {
    route: "POST /api/v1/admin/extension-permissions/:name/approve",
    category: "human-only",
    reason:
      "Human security consent: a person approves an extension revision's permission review, full access included with one acknowledgement per realm; refused unattended",
  },
  {
    route: "POST /api/v1/admin/extension-permissions/:name/kills/:killId/contain",
    category: "human-only",
    reason:
      "Human security consent: a super admin confirms which sessions and credentials to revoke in a web session",
  },
  {
    route: "POST /api/v1/admin/extension-permissions/:name/restore",
    category: "human-only",
    reason:
      "Human security consent: restoring revoked permissions widens an extension grant, with fresh acknowledgement of any restored full-access realm",
  },
  {
    route: "POST /api/v1/admin/extensions/:name/install",
    category: "human-only",
    reason:
      "Points an extension at a package from the package store (a new install or a version change); the package comes from an npm import or a stored package whose permissions a person reviews, and new permissions wait for that person's approval, so the install stays with the review the person confirms",
  },
  {
    route: "POST /api/v1/admin/extensions/:name/delete-data",
    category: "human-only",
    reason:
      "A super admin confirms the irreversible deletion of an extension's data in a human session (session-only route). The extensions.delete-data operation opens the extension's page with the confirmation.",
  },
  {
    route: "POST /api/v1/admin/extensions/packages/npm",
    category: "human-only",
    reason:
      "Fetches an extension package and returns its permission review; installing it means confirming those permissions, which only a person does (spec §6.4)",
  },
  // meta
  {
    route: "GET /api/v1/meta",
    category: "transport",
    reason: "Pre-sign-in discovery for native clients: platform name, icon and protocol ranges",
  },
  // native-app sign-in (desktop client spec §6.5)
  {
    route: "POST /api/v1/app-auth/authorize",
    category: "human-only",
    reason: "A person consents in the browser to sign a native app in",
  },
  {
    route: "POST /api/v1/app-auth/token",
    category: "transport",
    reason: "A native app exchanges a one-time sign-in code; nothing for an agent",
  },
  // setup
  {
    route: "GET /api/v1/setup",
    category: "internal",
    reason:
      "First-run setup status the web app reads before any login, with no org and no actor yet; no operation gives it, an agent exists only after setup",
  },
  {
    route: "POST /api/v1/setup",
    category: "transport",
    reason: "Creates the first super admin account and password",
  },
  // catalog-admin
  {
    route: "POST /api/v1/admin/catalog/imports/:stagingId/confirm",
    category: "human-only",
    reason:
      "Human security consent: confirms an import review and its revision's permissions, full access with one acknowledgement per realm",
  },
  {
    route: "POST /api/v1/admin/catalog/imports/:stagingId/update",
    category: "human-only",
    reason:
      "Human security consent: confirms an import review and its revision's permissions together with the platform update it applies, full access with one acknowledgement per realm",
  },
  {
    route: "GET /api/v1/admin/catalog/items/:itemId/icons/:key",
    category: "transport",
    reason: "Serves named plugin icon image bytes",
  },
  {
    route: "GET /api/v1/admin/catalog/items/:id/icon",
    category: "transport",
    reason: "Serves icon image bytes",
  },
  {
    route: "GET /api/v1/admin/catalog/connector-templates/:templateId/icon",
    category: "transport",
    reason: "Serves icon image bytes",
  },
  {
    route: "GET /api/v1/admin/catalog/:itemId/guides/:guideId",
    category: "internal",
    reason:
      "The super admin's preview of a plugin's setup guide for the admin console, with no org and no target; no operation gives it, agents assist with the org guides an org member sees (channels.schema, connectors.kinds)",
  },
  {
    route: "GET /api/v1/admin/catalog/items/:id/permission-review",
    category: "human-only",
    reason:
      "Prepares a pending catalog revision for a person's installation and permission confirmation",
  },
  {
    route: "POST /api/v1/admin/catalog/items/:id/confirm",
    category: "human-only",
    reason: "Confirms a catalog item's reviewed changes, an approval decision",
  },
  // marketplaces
  {
    route: "GET /api/v1/admin/marketplaces/:id/icons/:sha256",
    category: "transport",
    reason: "Serves icon image bytes",
  },
  {
    route: "GET /api/v1/orgs/:orgId/marketplaces/:id/icons/:sha256",
    category: "transport",
    reason: "Serves icon image bytes",
  },
  // org-catalog
  {
    route: "GET /api/v1/orgs/:orgId/catalog/:itemId/icons/:key",
    category: "transport",
    reason: "Serves named plugin icon image bytes",
  },
  {
    route: "GET /api/v1/orgs/:orgId/catalog/:itemId/icon",
    category: "transport",
    reason: "Serves icon image bytes",
  },
  {
    route: "GET /api/v1/orgs/:orgId/connector-templates/:templateId/icon",
    category: "transport",
    reason: "Serves icon image bytes",
  },
  {
    route: "GET /api/v1/orgs/:orgId/connectors/:connectorId/icon",
    category: "transport",
    reason: "Serves icon image bytes",
  },
  {
    route: "POST /api/v1/orgs/:orgId/catalog-requests/:id/decide",
    category: "internal",
    reason: "Catalog approvals require a session. Tokens may only reject requests.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/catalog-requests/:id/dismiss",
    category: "human-only",
    reason: "Dismisses another person's catalog request",
  },
  {
    route: "POST /api/v1/admin/catalog/requests/:id/decide",
    category: "internal",
    reason: "Catalog approvals require a session. Tokens may only reject requests.",
  },
  // org-uploads
  {
    route: "POST /api/v1/orgs/:orgId/catalog/uploads/:stagingId/confirm",
    category: "human-only",
    reason:
      "Confirms a staged plugin review (reached by the link card of the staged plugin), a trust decision by the person",
  },
  // health
  { route: "GET /healthz", category: "transport", reason: "Liveness probe for the orchestrator" },
  { route: "GET /readyz", category: "transport", reason: "Readiness probe for the orchestrator" },
];
