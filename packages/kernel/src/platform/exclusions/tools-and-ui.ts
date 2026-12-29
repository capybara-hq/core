import type { Exclusion } from "./types.js";

/** Approvals, connectors, OAuth, questions, UI, automations, client extensions, and theme exclusions. */
export const TOOLS_AND_UI_EXCLUSIONS: readonly Exclusion[] = [
  // approvals
  {
    route: "POST /api/v1/orgs/:orgId/approvals/:id/decision",
    category: "human-only",
    reason:
      "Decides a tool permission approval or a network ask; only the person decides (spec §6.4); a person must decide network access on their own device; reading what waits is approvals.waiting / approvals.get",
  },
  {
    route: "GET /api/v1/orgs/:orgId/me/tool-grants",
    category: "human-only",
    reason: "Lists the caller's standing permission grants",
  },
  {
    route: "DELETE /api/v1/orgs/:orgId/me/tool-grants/:agentId/:toolKey",
    category: "internal",
    reason: "Revokes a standing permission grant",
  },
  // connectors
  {
    route: "GET /api/v1/orgs/:orgId/connectors/prompts",
    category: "internal",
    reason:
      "Feeds the slash menu of the web input box: prompt templates of remote servers, written for a person to fill in and send; no operation gives them, an agent has no one to send them to",
  },
  {
    route: "GET /api/v1/orgs/:orgId/connectors/resources",
    category: "internal",
    reason:
      "Feeds the @ picker of the web input box, whose second level lists one connector's readable resources (`connectorId`); no operation gives it, an agent reads connector resources through its connector tools",
  },
  {
    route: "POST /api/v1/orgs/:orgId/connectors/:connectorId/prompts/:name",
    category: "internal",
    reason:
      "Renders a remote server's prompt into text for the web input box, for the person to send; it calls the server with the person's own credential",
  },
  {
    route: "POST /api/v1/orgs/:orgId/connectors/:connectorId/tools/:name/review",
    category: "human-only",
    reason: "Reviews a connector tool change, an approval decision",
  },
  {
    route: "GET /api/v1/orgs/:orgId/connectors/:connectorId/tool-policies/me",
    category: "internal",
    reason:
      "Display list of the connector card's 权限 sheet; connectors.get gives an agent the tools and their org defaults",
  },
  {
    route: "PUT /api/v1/orgs/:orgId/connectors/:connectorId/tool-policies/me",
    category: "internal",
    reason:
      "A member's own tool policies decide what agents may call with their connection without asking; an agent must never loosen them for itself",
  },
  {
    route: "GET /api/v1/orgs/:orgId/tools/extensions",
    category: "internal",
    reason:
      "Display list for the agent form's extension tool picker; org-security.get provides the policy catalog",
  },
  {
    route: "GET /api/v1/oauth/callback",
    category: "secret",
    reason: "Receives the OAuth authorization code",
  },
  {
    route: "GET /api/v1/orgs/:orgId/questions/:id",
    category: "internal",
    reason: "Reads an ordinary question for the conversation participant",
  },
  {
    route: "POST /api/v1/orgs/:orgId/questions/:id/answer",
    category: "internal",
    reason: "Participant input for an ordinary question grants no authority",
  },
  // ui
  {
    route: "GET /api/v1/orgs/:orgId/ui/contributions",
    category: "internal",
    reason:
      "Navigation entries of the web shell (panels, pages, embeds); ui.slots gives an agent the slots, nothing else here is acted on",
  },
  {
    route: "GET /api/v1/orgs/:orgId/ui/arrangement",
    category: "internal",
    reason:
      "Listing for the 界面位置 page; the arrangement is read and written through org-settings / admin settings",
  },
  {
    route: "GET /api/v1/orgs/:orgId/ui/views/:plugin/:id",
    category: "transport",
    reason: "Renders an extension UI view for the web app",
  },
  {
    route: "POST /api/v1/orgs/:orgId/inbox/items/:id/actions/:actionId",
    category: "human-only",
    reason:
      "Clicks a button of the person's own inbox item, which runs a plugin's UI action as that person; an agent never presses it for them (dismissing is an operation)",
  },
  {
    route: "GET /api/v1/orgs/:orgId/automations/templates",
    category: "internal",
    reason:
      "The web's From plugins sheet: the automation templates of the org's plugins, read only to activate one, which is a person's own act",
  },
  {
    route: "POST /api/v1/orgs/:orgId/automations/templates/preview",
    category: "internal",
    reason:
      "The read-only preview the web shows before a person activates a plugin automation template; its hash only feeds that activation",
  },
  {
    route: "POST /api/v1/orgs/:orgId/automations/templates/activate",
    category: "human-only",
    reason:
      "Activating a plugin automation template approves its tools for unattended runs as the person: consent is the person's own act, never an agent's (plugin automation templates spec §4.3)",
  },
  {
    route: "GET /api/v1/orgs/:orgId/automations/:id/template-update",
    category: "internal",
    reason:
      "The web's review of a plugin automation's template update, read only to apply or dismiss it, which is the owner's own act",
  },
  {
    route: "POST /api/v1/orgs/:orgId/automations/:id/template-update",
    category: "human-only",
    reason:
      "Applying a template update approves the template's new tools for unattended runs as the owner: consent is the person's own act, never an agent's (plugin automation templates spec §4.4)",
  },
  {
    route: "POST /api/v1/orgs/:orgId/automations/offers/:id/accept",
    category: "human-only",
    reason:
      "Accepts work an extension assigned to the person and their agent, so the agent runs it as that person: consent is the person's own act, never an agent's (collaboration spec §4.4)",
  },
  {
    route: "POST /api/v1/orgs/:orgId/automations/offers/:id/decline",
    category: "internal",
    reason:
      "Declines work offered to the person, which tells the person who assigned it: the person's own answer to the offer, never an agent's (collaboration spec §4.4)",
  },
  {
    route: "POST /api/v1/orgs/:orgId/ui/actions/:plugin/:id",
    category: "transport",
    reason: "Runs an extension UI action from the web app",
  },
  {
    route: "POST /api/v1/orgs/:orgId/ui/query/:plugin/:id",
    category: "transport",
    reason: "the web's channel for plugin components; agents use the plugin's tools",
  },
  {
    route: "POST /api/v1/orgs/:orgId/ui/embeds/:plugin/:id/token",
    category: "transport",
    reason: "Issues an embed token for an iframe",
  },
  {
    route: "GET /api/v1/orgs/:orgId/ui/stream",
    category: "transport",
    reason: "Server-sent event stream of UI invalidations",
  },
  {
    route: "GET /api/v1/orgs/:orgId/me/stream",
    category: "transport",
    reason: "Server-sent event stream of inbox and request invalidations",
  },
  {
    route: "GET /api/v1/admin/ui/contributions",
    category: "internal",
    reason:
      "Navigation entries of the admin console (platform pages); ui.slots gives an agent the slots, nothing else here is acted on",
  },
  {
    route: "GET /api/v1/admin/ui/arrangement",
    category: "internal",
    reason:
      "Listing for the 界面位置 page; the arrangement is read and written through org-settings / admin settings",
  },
  {
    route: "GET /api/v1/admin/ui/views/:plugin/:id",
    category: "transport",
    reason: "Renders an extension UI view for the web app",
  },
  {
    route: "POST /api/v1/admin/ui/actions/:plugin/:id",
    category: "transport",
    reason: "Runs an extension UI action from the web app",
  },
  {
    route: "POST /api/v1/admin/ui/query/:plugin/:id",
    category: "transport",
    reason: "the web's channel for plugin components; agents use the plugin's tools",
  },
  {
    route: "POST /api/v1/admin/ui/embeds/:plugin/:id/token",
    category: "transport",
    reason: "Issues an embed token for an iframe",
  },
  {
    route: "GET /api/v1/admin/ui/stream",
    category: "transport",
    reason: "Server-sent event stream of UI invalidations",
  },
  // client extensions (client extensions spec §9.2-§9.3)
  {
    route: "GET /api/v1/client/:plugin/:build/*",
    category: "transport",
    reason: "Serves a plugin's client code, stylesheets and assets to the browser that runs them",
  },
  {
    route: "GET /api/v1/orgs/:orgId/ui/client",
    category: "internal",
    reason:
      "The web shell's list of client code to load (file URLs and integrity); no operation gives it, nothing an agent acts on",
  },
  {
    route: "GET /api/v1/admin/ui/client",
    category: "internal",
    reason:
      "The admin console's list of platform page client code to load; no operation gives it, nothing an agent acts on",
  },
  {
    route: "POST /api/v1/orgs/:orgId/ui/client/reports",
    category: "transport",
    reason: "Fire-and-forget crash report sent by the browser that ran the client code",
  },
  {
    route: "POST /api/v1/admin/ui/client/reports",
    category: "transport",
    reason: "Fire-and-forget crash report sent by the admin console that ran the client code",
  },
  // themes (themes spec §8-§9)
  {
    route: "GET /api/v1/themes/:id/:version/:revision/theme.css",
    category: "transport",
    reason: "Serves a theme version's stylesheet to the browser; an agent reads themes.list",
  },
  {
    route: "GET /api/v1/themes/:id/:version/assets/:file",
    category: "transport",
    reason: "Serves a theme version's font and logo bytes to the browser",
  },
  // the platform icon (mobile layout spec §10.2.1)
  {
    route: "GET /api/v1/platform/icon/:purpose",
    category: "transport",
    reason: "Public image delivery for the manifest and favicons",
  },
  {
    route: "GET /api/v1/platform/theme",
    category: "transport",
    reason: "The platform default theme for the web's pages before sign-in; no session to act for",
  },
];
