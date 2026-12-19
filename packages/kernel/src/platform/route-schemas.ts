import type { z } from "zod";
import { ADMIN_ROUTES } from "../admin/admin.schemas.js";
import { ADMIN_ITEM_ROUTES } from "../admin/admin-items.schemas.js";
import { AUDIT_ROUTES } from "../admin/audit.schemas.js";
import { CLOUD_CREDENTIAL_ROUTES } from "../admin/cloud-credentials.schemas.js";
import { ADMIN_EXTENSION_ROUTES } from "../admin/extensions.schemas.js";
import { LOGIN_SOURCE_ROUTES } from "../admin/login-sources.schemas.js";
import { ORG_NETWORK_ROUTES } from "../admin/org-network.schemas.js";
import { OUTBOX_DEAD_ROUTES } from "../admin/outbox-dead.schemas.js";
import { OVERVIEW_ROUTES } from "../admin/overview.schemas.js";
import { AGENT_ROUTES } from "../agents/agents.schemas.js";
import { AGENT_TEMPLATE_ROUTES } from "../agents/templates.schemas.js";
import { AUTOMATION_ROUTES } from "../automations/automations.schemas.js";
import { AUTOMATION_TEMPLATE_ROUTES } from "../automations/templates.schemas.js";
import { BACKGROUND_ROUTES } from "../background/background.schemas.js";
import { ADMIN_CATALOG_ROUTES } from "../catalog/admin-catalog.schemas.js";
import { APPEARANCE_ROUTES } from "../catalog/appearance.schemas.js";
import { COMPONENT_SCOPE_ROUTES } from "../catalog/component-scope.schemas.js";
import { MARKETPLACE_ROUTES } from "../catalog/marketplaces.schemas.js";
import { ORG_CATALOG_ROUTES } from "../catalog/org-catalog.schemas.js";
import { ORG_EXTENSION_ROUTES } from "../catalog/org-extension.schemas.js";
import { ORG_PLUGIN_UPLOAD_ROUTES } from "../catalog/org-plugin-uploads.schemas.js";
import { CHANNEL_ROUTES } from "../channels/channels.schemas.js";
import { CONVERSATION_ROUTES } from "../conversations/conversations.schemas.js";
import { DEVICE_ROUTES } from "../devices/devices.schemas.js";
import { EVAL_ROUTES } from "../evals/evals.schemas.js";
import { CAPABILITY_AVAILABILITY_ROUTES } from "../extensions/capability-availability.schemas.js";
import { CAPACITY_OVERRIDE_ROUTES } from "../extensions/isolated/capacity-overrides.schemas.js";
import { PERMISSION_ROUTES } from "../extensions/permissions.schemas.js";
import { EXTENSION_POINT_ROUTES } from "../extensions/point-defaults.schemas.js";
import { FILE_ROUTES } from "../files/library.schemas.js";
import { FILE_PREVIEWER_ROUTES } from "../files/previewers.schemas.js";
import { ME_ROUTES } from "../identity/me.schemas.js";
import { INBOX_ROUTES } from "../inbox/inbox.schemas.js";
import { ORG_MODEL_ROUTES } from "../models/org-models.schemas.js";
import { DIRECTORY_SYNC_ROUTES } from "../orgs/directory-sync.schemas.js";
import { ORG_ROUTES, ORG_SETTINGS_ROUTES } from "../orgs/orgs.schemas.js";
import { PUSH_ROUTES } from "../push/push.schemas.js";
import { SETUP_CHECK_ROUTES } from "../setup/setup-checks.schemas.js";
import { SETUP_GUIDE_ROUTES } from "../setup/setup-guides.schemas.js";
import { SHARE_ROUTES } from "../shares/shares.schemas.js";
import { SKILL_ROUTES } from "../skills/skills.schemas.js";
import { PLATFORM_ICON_ROUTES } from "../themes/platform-icon.schemas.js";
import { THEME_ROUTES } from "../themes/themes.schemas.js";
import { APPROVAL_ROUTES } from "../tools/approvals.schemas.js";
import { CONNECTOR_ROUTES } from "../tools/connectors.schemas.js";
import { OAUTH_ROUTES } from "../tools/oauth/oauth.schemas.js";
import { UI_ROUTES } from "../ui/ui.schemas.js";

/**
 * The zod schemas one HTTP route validates (spec §14.5 item 3), as its controller uses them:
 * `route` is the `check:platform-ops` key (`POST /api/v1/orgs/:orgId/skills`), `params` its path
 * params but `:orgId` (the conversation's org, never an operation field).
 */
export interface RouteSchemas {
  route: string;
  body?: z.ZodType;
  query?: z.ZodType;
  params?: z.ZodType;
}

/**
 * Every route a Platform operation mirrors, from the exported `<domain>.schemas.ts` next to each
 * controller. An operation builds its input from these (`pick` / `omit` / `extend`); the parity
 * test in `tools/checks` compares the two. A route mirrored by a new operation adds its entry here.
 */
export const ROUTE_SCHEMAS: readonly RouteSchemas[] = [
  ...SKILL_ROUTES,
  ...AGENT_ROUTES,
  ...AGENT_TEMPLATE_ROUTES,
  ...ORG_CATALOG_ROUTES,
  ...ADMIN_CATALOG_ROUTES,
  ...MARKETPLACE_ROUTES,
  ...CONNECTOR_ROUTES,
  ...OAUTH_ROUTES,
  ...COMPONENT_SCOPE_ROUTES,
  ...ORG_EXTENSION_ROUTES,
  ...CONVERSATION_ROUTES,
  // Task 7: admin accounts, orgs, deployment settings, platform models
  ...ADMIN_ROUTES,
  ...ORG_ROUTES,
  // Task 8: admin catalog, extensions, marketplaces, models, org uploads
  ...ADMIN_EXTENSION_ROUTES,
  ...CAPACITY_OVERRIDE_ROUTES,
  ...PERMISSION_ROUTES,
  ...ORG_PLUGIN_UPLOAD_ROUTES,
  ...EXTENSION_POINT_ROUTES,
  ...CAPABILITY_AVAILABILITY_ROUTES,
  ...ORG_MODEL_ROUTES,
  // Task 9: inbox and pending reads
  ...INBOX_ROUTES,
  ...APPROVAL_ROUTES,
  // Task 10: channels, org settings
  ...CHANNEL_ROUTES,
  ...ORG_SETTINGS_ROUTES,
  // Task 11: evals, background tasks, file previewers
  ...EVAL_ROUTES,
  ...BACKGROUND_ROUTES,
  ...FILE_PREVIEWER_ROUTES,
  // Task 11b: devices
  ...DEVICE_ROUTES,
  // retained cloud credential versions (E2B transport spec §3.4)
  ...CLOUD_CREDENTIAL_ROUTES,
  // personal preferences (run context spec §3.4)
  ...ME_ROUTES,
  // push preferences (mobile app spec §9.4)
  ...PUSH_ROUTES,
  // themes (themes spec §9)
  ...THEME_ROUTES,
  // the platform icon (mobile layout spec §10.2.1)
  ...PLATFORM_ICON_ROUTES,
  // a plugin's suggested appearance (client extensions spec §6.5)
  ...APPEARANCE_ROUTES,
  // setup guide checks (setup guides v2 §10.3, §12)
  ...SETUP_CHECK_ROUTES,
  ...SETUP_GUIDE_ROUTES,
  // UI slots (UI slots spec §3)
  ...UI_ROUTES,
  // every org's agents and connectors (admin agents and connectors spec §4)
  ...ADMIN_ITEM_ROUTES,
  // automations (scheduled tasks spec §10)
  ...AUTOMATION_ROUTES,
  ...AUTOMATION_TEMPLATE_ROUTES,
  // the admin overview and the platform-level audit log (admin overview spec §5.2)
  ...OVERVIEW_ROUTES,
  ...AUDIT_ROUTES,
  // dead outbox rows (transactional outbox spec §3.4)
  ...OUTBOX_DEAD_ROUTES,
  // org network allowances (plugin safe fetch spec)
  ...ORG_NETWORK_ROUTES,
  ...LOGIN_SOURCE_ROUTES,
  // shares of conversation files (file sharing spec §10)
  ...SHARE_ROUTES,
  // the person's file library (file library spec §6)
  ...FILE_ROUTES,
  // directory sync state (multi-capability extension pages spec §3)
  ...DIRECTORY_SYNC_ROUTES,
];
