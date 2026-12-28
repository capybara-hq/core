import type { Exclusion } from "./types.js";

/** Identity, authentication, SSO, personal tokens, push registrations, and org route exclusions. */
export const IDENTITY_AND_ORGS_EXCLUSIONS: readonly Exclusion[] = [
  // identity
  {
    route:
      "POST /api/v1/orgs/:orgId/conversations/:conversationId/runs/:runId/calls/:callId/initial-password",
    category: "secret",
    reason:
      "Returns a generated initial password once, on the web, to the person the account creation call was made for",
  },
  {
    route:
      "POST /api/v1/orgs/:orgId/conversations/:conversationId/runs/:runId/calls/:callId/invitation-link",
    category: "secret",
    reason:
      "Returns an invitation link once, on the web, to the person the orgs.invite call was made for",
  },
  {
    route: "POST /api/v1/auth/reauth",
    category: "human-only",
    reason: "Verifies a password for the person's current browser session",
  },
  { route: "POST /api/v1/auth/login", category: "transport", reason: "Password login" },
  { route: "POST /api/v1/auth/refresh", category: "transport", reason: "Rotates a refresh token" },
  { route: "POST /api/v1/auth/logout", category: "transport", reason: "Ends the login session" },
  {
    route: "GET /api/v1/me",
    category: "internal",
    reason:
      "Account profile the web app loads for its own session; platform.me gives an agent the same facts",
  },
  {
    route: "PUT /api/v1/me/current-org",
    category: "human-only",
    reason: "Switches the web session's current org",
  },
  {
    route: "PATCH /api/v1/me/profile",
    category: "human-only",
    reason: "Changes the person's own name and avatar",
  },
  {
    route: "POST /api/v1/me/avatar/uploads",
    category: "human-only",
    reason: "The person's own avatar: only the person sets it, an agent never does",
  },
  {
    route: "PUT /api/v1/me/password",
    category: "human-only",
    reason: "Changes the account password",
  },
  {
    route: "POST /api/v1/me/tokens",
    category: "human-only",
    reason: "Creates a personal access token",
  },
  {
    route: "GET /api/v1/me/tokens",
    category: "human-only",
    reason: "Lists personal access tokens",
  },
  {
    route: "DELETE /api/v1/me/tokens/:tokenId",
    category: "human-only",
    reason: "Revokes a personal access token",
  },
  {
    route: "POST /api/v1/me/push-registrations",
    category: "human-only",
    reason: "Registers the person's own app install for push; a device action of the person's app",
  },
  {
    route: "DELETE /api/v1/me/push-registrations/:id",
    category: "human-only",
    reason:
      "Removes one of the person's app installs from push (sign-out, profile removal, settings)",
  },
  {
    route: "GET /api/v1/me/push-registrations",
    category: "human-only",
    reason: "Lists the person's own app installs that receive push, for the settings page",
  },
  {
    route: "GET /api/v1/auth/sources",
    category: "internal",
    reason:
      "Login source list the web sign-in page renders before a session exists; no operation gives it, a signed-in agent has nothing to choose",
  },
  {
    route: "GET /api/v1/auth/sso/:plugin/start",
    category: "secret",
    reason: "Starts an SSO login with state and PKCE",
  },
  {
    route: "GET /api/v1/auth/sso/:plugin/callback",
    category: "secret",
    reason: "Completes an SSO login from the identity provider",
  },
  {
    route: "POST /api/v1/auth/sso/:plugin/start",
    category: "human-only",
    reason:
      "A person links their own external account: the browser goes on to the identity provider's sign-in",
  },
  {
    route: "GET /api/v1/auth/sso/link",
    category: "secret",
    reason: "A person's own sign-in with a password: the link page's view of a pending link",
  },
  {
    route: "POST /api/v1/auth/sso/link",
    category: "secret",
    reason: "A person's own sign-in with a password: completes a pending link and signs in",
  },
  {
    route: "POST /api/v1/auth/handoffs/redeem",
    category: "human-only",
    reason:
      "Redeems a shell's browser handoff in the person's own signed-in browser; it starts an OAuth or SSO flow there",
  },
  {
    route: "GET /api/v1/bind/:token",
    category: "human-only",
    reason: "Shows a one-time identity binding link",
  },
  {
    route: "POST /api/v1/bind/:token",
    category: "human-only",
    reason: "Binds an external identity to an account",
  },
  {
    route: "GET /api/v1/me/identities",
    category: "human-only",
    reason: "Lists the account's linked login identities",
  },
  {
    route: "DELETE /api/v1/me/identities/:source/:externalId",
    category: "human-only",
    reason: "Unlinks a login identity",
  },
  // orgs
  {
    route: "POST /api/v1/orgs/:orgId/extensions/:extension/directory/sync",
    category: "human-only",
    reason: "Adds and removes org members from the directory; only an admin, by hand, starts it",
  },
  {
    route: "GET /api/v1/invitations/:token",
    category: "secret",
    reason: "Shows an invitation to its recipient",
  },
  {
    route: "POST /api/v1/invitations/:token/accept",
    category: "secret",
    reason: "Accepts an invitation into an org",
  },
  {
    route: "POST /api/v1/orgs",
    category: "human-only",
    reason: "Creates an org and makes the caller its owner",
  },
  {
    route: "GET /api/v1/orgs/:orgId/members/directory",
    category: "internal",
    reason:
      "The web's whole member list for owner pickers and member names; orgs.members gives an agent the same members page by page",
  },
  {
    route: "GET /api/v1/admin/orgs/directory",
    category: "internal",
    reason:
      "The super admin console's whole org list for org filters, pickers and names; orgs.list gives an agent the same orgs page by page",
  },
  {
    route: "GET /api/v1/orgs/:orgId/automations/next-runs",
    category: "internal",
    reason:
      "The web calendar's whole task list reduced to status and next run for its empty state; automations.list gives an agent the same tasks page by page",
  },
  {
    route: "GET /api/v1/orgs",
    category: "internal",
    reason:
      "The web's org switcher across the caller's orgs; an agent works in its conversation's org (orgs.current)",
  },
  {
    route: "GET /api/v1/orgs/:orgId/deletion-preview",
    category: "human-only",
    reason: "Owner consent to organization erasure",
  },
  {
    route: "GET /api/v1/admin/audit/orphan-candidates",
    category: "human-only",
    reason: "Super admin manual investigation only, no agent use",
  },
  { route: "DELETE /api/v1/orgs/:orgId", category: "human-only", reason: "Deletes the whole org" },
  {
    route: "POST /api/v1/admin/devices/cloud-credentials/:versionId/retire",
    category: "human-only",
    reason: "Retires a cloud engine key and may strand cloud resources: super admin decision only",
  },
  {
    route: "POST /api/v1/orgs/:orgId/transfer",
    category: "human-only",
    reason: "Transfers org ownership",
  },
  {
    route: "POST /api/v1/orgs/:orgId/leave",
    category: "human-only",
    reason: "Removes the caller from the org",
  },
  {
    route: "POST /api/v1/orgs/:orgId/service-tokens",
    category: "human-only",
    reason: "Creates a service token",
  },
  {
    route: "GET /api/v1/orgs/:orgId/service-tokens",
    category: "human-only",
    reason: "Lists service tokens",
  },
  {
    route: "DELETE /api/v1/orgs/:orgId/service-tokens/:tokenId",
    category: "human-only",
    reason: "Revokes a service token",
  },
];
