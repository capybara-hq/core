import { accountRoutes } from "./routes/account";
import { adminRoutes } from "./routes/admin";
import { adminPluginRoutes } from "./routes/admin-plugins";
import { agentRoutes } from "./routes/agents";
import { authRoutes } from "./routes/auth";
import {
  applyDesktopOnly,
  DESKTOP_ONLY_PREFIXES,
  desktopOnlyFor,
  MEMBER_READABLE_ON_TOUCH,
  matchRouteIn,
  UNKNOWN_ROUTE,
} from "./routes/match";
import { pluginRoutes } from "./routes/plugins";
import { settingsRoutes } from "./routes/settings";
import { noQueries, type RouteCtx, type RouteEntry } from "./routes/types";
import { workspaceRoutes } from "./routes/workspace";

export {
  DESKTOP_ONLY_PREFIXES,
  desktopOnlyFor,
  MEMBER_READABLE_ON_TOUCH,
  type RouteCtx,
  type RouteEntry,
  UNKNOWN_ROUTE,
};

/**
 * Every `page.tsx` under `app/(app)` and `app/(auth)`, one entry each (a test walks the app dir).
 * Patterns and `none` reasons are string literals directly in this file: the `web-query-route-table`
 * static check parses them from `lib/query/routes.ts`.
 */
const ROUTE_TABLE: readonly RouteEntry[] = [
  { pattern: "/account/connections", ...accountRoutes.connections },
  { pattern: "/account/grants", ...accountRoutes.grants },
  { pattern: "/account/identities", ...accountRoutes.identities },
  { pattern: "/account/notifications", ...accountRoutes.notifications },
  { pattern: "/account/shares", ...accountRoutes.shares },
  { pattern: "/account/profile", ...accountRoutes.profile },
  { pattern: "/account/preferences", ...accountRoutes.preferences },
  { pattern: "/admin", ...adminRoutes.overview },
  { pattern: "/admin/capacity", ...adminRoutes.capacity },
  {
    pattern: "/admin/usage",
    none: "Usage is requested in the browser's time zone after hydration.",
    queries: noQueries,
  },
  { pattern: "/admin/audit", ...adminRoutes.audit },
  { pattern: "/admin/accounts", ...adminRoutes.accounts },
  { pattern: "/admin/erasure-requests/[workId]", ...adminRoutes.erasureRequest },
  { pattern: "/admin/p/[plugin]/[id]", ...adminRoutes.pluginPage },
  { pattern: "/admin/inbox", ...adminRoutes.inbox },
  { pattern: "/admin/capabilities", ...adminRoutes.capabilities },
  { pattern: "/admin/capabilities/models/[plugin]", ...adminRoutes.capabilityModelPlugin },
  { pattern: "/admin/capabilities/[section]", ...adminRoutes.capabilitySection },
  { pattern: "/admin/marketplace", ...adminRoutes.marketplace },
  { pattern: "/admin/marketplace/sources", ...adminRoutes.marketplaceSources },
  { pattern: "/admin/plugins/extensions", ...adminPluginRoutes.extensions },
  { pattern: "/admin/push", ...adminRoutes.push },
  { pattern: "/admin/storage", ...adminRoutes.storage },
  { pattern: "/admin/orgs", ...adminRoutes.orgs },
  { pattern: "/admin/skills", ...adminRoutes.skills },
  { pattern: "/admin/skills/[id]", ...adminRoutes.skillDetail },
  { pattern: "/admin/themes", ...adminRoutes.themes },
  { pattern: "/admin/themes/[id]", ...adminRoutes.themeDetail },
  { pattern: "/admin/connectors", ...adminRoutes.connectors },
  { pattern: "/admin/connectors/[id]", ...adminRoutes.connectorDetail },
  { pattern: "/admin/connectors/templates", ...adminRoutes.connectorTemplates },
  { pattern: "/admin/connectors/templates/[id]", ...adminRoutes.connectorTemplateDetail },
  { pattern: "/admin/agents", ...adminRoutes.agents },
  { pattern: "/admin/agents/[id]", ...adminRoutes.agentDetail },
  { pattern: "/admin/agents/templates", ...adminRoutes.agentTemplates },
  { pattern: "/admin/agents/templates/[id]", ...adminRoutes.agentTemplateDetail },
  { pattern: "/admin/plugins", ...adminPluginRoutes.list },
  {
    pattern: "/admin/plugins/extensions/[name]/permissions",
    ...adminPluginRoutes.extensionPermissions,
  },
  { pattern: "/admin/plugins/extensions/[name]", ...adminPluginRoutes.extensionDetail },
  { pattern: "/admin/plugins/[itemId]", ...adminPluginRoutes.detail },
  { pattern: "/admin/plugins/import", ...adminPluginRoutes.import },
  { pattern: "/admin/plugins/pending", ...adminPluginRoutes.pending },
  { pattern: "/admin/plugins/inventory", ...adminPluginRoutes.inventory },
  { pattern: "/admin/settings", ...adminRoutes.settings },
  { pattern: "/agents", ...agentRoutes.list },
  { pattern: "/agents/[id]", ...agentRoutes.detail },
  { pattern: "/agents/new", ...agentRoutes.new },
  { pattern: "/agents/templates/[id]", ...agentRoutes.templateDetail },
  { pattern: "/bind/[token]", ...authRoutes.bind },
  { pattern: "/change-password", ...authRoutes.changePassword },
  { pattern: "/apps/authorize", ...authRoutes.appsAuthorize },
  { pattern: "/devices/link", ...authRoutes.devicesLink },
  { pattern: "/channels", ...workspaceRoutes.channels },
  { pattern: "/channels/[id]", ...workspaceRoutes.channelDetail },
  { pattern: "/channels/new", ...workspaceRoutes.channelNew },
  // The new conversation, the workspace home (`/chat` redirects here, maintainer decision
  // 2026-11-07).
  { pattern: "/", ...workspaceRoutes.home },
  { pattern: "/onboarding/[step]", ...workspaceRoutes.onboardingStep },
  { pattern: "/chat/[conversationId]", ...workspaceRoutes.chat },
  { pattern: "/connectors", ...workspaceRoutes.connectors },
  { pattern: "/connectors/[connectorId]", ...workspaceRoutes.connectorDetail },
  { pattern: "/conversations", ...workspaceRoutes.conversations },
  { pattern: "/devices", ...workspaceRoutes.devices },
  { pattern: "/devices/[id]", ...workspaceRoutes.deviceDetail },
  { pattern: "/connectors/install", ...workspaceRoutes.connectorInstall },
  { pattern: "/evals", ...agentRoutes.evals },
  { pattern: "/evals/[setId]", ...agentRoutes.evalSet },
  { pattern: "/evals/[setId]/cases/[caseId]", ...agentRoutes.evalCase },
  { pattern: "/evals/[setId]/run", ...agentRoutes.evalSetRun },
  { pattern: "/evals/new", ...agentRoutes.evalNew },
  { pattern: "/evals/runs/[runId]", ...agentRoutes.evalRun },
  { pattern: "/files", ...workspaceRoutes.files },
  { pattern: "/inbox", ...workspaceRoutes.inbox },
  { pattern: "/handoff/[ticket]", ...authRoutes.handoffTicket },
  { pattern: "/handoff/done", ...authRoutes.handoffDone },
  { pattern: "/invite/[token]", ...authRoutes.invite },
  { pattern: "/login", ...authRoutes.login },
  { pattern: "/login/link", ...authRoutes.loginLink },
  { pattern: "/p/[plugin]/[id]", ...pluginRoutes.pluginPage },
  {
    pattern: "/capabilities",
    none: "The role-aware landing view sends the reader to the first permitted section.",
    queries: noQueries,
  },
  { pattern: "/capabilities/models", ...pluginRoutes.capabilityModels },
  { pattern: "/capabilities/models/[plugin]", ...pluginRoutes.capabilityModelPlugin },
  { pattern: "/capabilities/web-tools", ...pluginRoutes.capabilityWebTools },
  { pattern: "/capabilities/file-previews", ...pluginRoutes.capabilityFilePreviews },
  { pattern: "/capabilities/context", ...pluginRoutes.capabilityContext },
  { pattern: "/capabilities/trigger-sources", ...pluginRoutes.capabilityTriggerSources },
  { pattern: "/marketplace", ...pluginRoutes.marketplace },
  { pattern: "/plugins", ...pluginRoutes.list },
  { pattern: "/plugins/extensions", ...pluginRoutes.extensions },
  { pattern: "/plugins/[itemId]", ...pluginRoutes.detail },
  { pattern: "/plugins/[itemId]/enable", ...pluginRoutes.enable },
  { pattern: "/plugins/extensions/[name]", ...pluginRoutes.extensionDetail },
  { pattern: "/s/[code]", ...authRoutes.share },
  { pattern: "/settings/members", ...settingsRoutes.members },
  { pattern: "/settings/organization", ...settingsRoutes.organization },
  { pattern: "/automations", ...settingsRoutes.automations },
  { pattern: "/automations/new", ...settingsRoutes.automationNew },
  { pattern: "/automations/[id]", ...settingsRoutes.automationDetail },
  { pattern: "/settings/appearance", ...settingsRoutes.appearance },
  { pattern: "/settings/navigation", ...settingsRoutes.navigation },
  { pattern: "/settings/automations", ...settingsRoutes.automationsSettings },
  { pattern: "/settings/security", ...settingsRoutes.security },
  { pattern: "/settings/sandbox", ...settingsRoutes.sandbox },
  { pattern: "/settings/audit", ...settingsRoutes.audit },
  { pattern: "/settings/shares", ...settingsRoutes.shares },
  { pattern: "/settings/tokens", ...settingsRoutes.tokens },
  {
    pattern: "/setup",
    queries: noQueries,
    none: "no kernel read before the form: the setup layout asks the kernel itself",
  },
  { pattern: "/skills", ...agentRoutes.skills },
  { pattern: "/skills/[id]", ...agentRoutes.skillDetail },
  { pattern: "/trajectories", ...agentRoutes.trajectories },
  { pattern: "/trajectories/[conversationId]", ...agentRoutes.trajectoryDetail },
  // Any other path under (app): its page throws `notFound()` (HTTP 404 inside the App Shell).
  { pattern: "/[...rest]", queries: noQueries, none: "unknown route: 404" },
];

/** The route table: every entry, the ones under {@link DESKTOP_ONLY_PREFIXES} flagged. */
export const ROUTES: readonly RouteEntry[] = applyDesktopOnly(ROUTE_TABLE);

/**
 * The entry that serves `path` (with or without its query), as Next picks it: static segments win
 * over dynamic ones, and `[...rest]` matches last. `null` when no page serves it.
 */
export function matchRoute(
  path: string,
  routes: readonly RouteEntry[] = ROUTES,
): { entry: RouteEntry; params: Record<string, string>; search: URLSearchParams } | null {
  return matchRouteIn(path, routes);
}
