export type ExclusionCategory = "human-only" | "secret" | "transport" | "internal";

type Exclusion = { route: string; category: ExclusionCategory; reason: string };
/** Permanent route exclusions for the Platform tool, enforced by check:platform-ops (spec §9). */
export const PLATFORM_EXCLUSIONS: readonly Exclusion[] = [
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
    route: "POST /api/v1/orgs/:orgId/conversations/:id/read-position",
    category: "human-only",
    reason: "Only the interactive owner's UI can report seeing a reply.",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/permissions",
    category: "human-only",
    reason: "Interactive owner session permission selection and device-bound consent",
  },
  {
    route: "PATCH /api/v1/orgs/:orgId/conversations/:id/permissions",
    category: "human-only",
    reason: "Interactive owner session permission selection and device-bound consent",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversation-location",
    category: "human-only",
    reason: "Resolves the owner's sidebar selection for the interactive first-message draft",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversation-permission-preview",
    category: "human-only",
    reason: "Interactive owner session permission selection and device-bound consent",
  },
  {
    route: "POST /api/v1/orgs/:orgId/conversations/first-message",
    category: "human-only",
    reason: "Interactive owner session permission selection and device-bound consent",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversation-targets",
    category: "human-only",
    reason: "lists the person's local agents for the web new conversation page",
  },
  {
    route: "POST /api/v1/orgs/:orgId/conversations/:id/local-mode",
    category: "human-only",
    reason: "An owner confirms the local agent mode and starting directory in a session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/conversations/:id/external-requests/:requestId",
    category: "human-only",
    reason: "the person decides a local agent's request",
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
  // agents
  {
    route: "POST /api/v1/orgs/:orgId/readiness/dismiss",
    category: "human-only",
    reason: "A person hides the onboarding checklist in their own workspace",
  },
  {
    route: "GET /api/v1/orgs/:orgId/agents/:agentId/avatar",
    category: "transport",
    reason: "Streams avatar image bytes",
  },
  {
    route: "GET /api/v1/orgs/:orgId/agents/:agentId/mentionable-connectors",
    category: "internal",
    reason:
      "Feeds the @ connector menu of the web input box; no operation gives it, an agent already has its connectors' tools",
  },
  {
    route: "POST /api/v1/orgs/:orgId/agents/:agentId/owner",
    category: "human-only",
    reason: "Transfers ownership of an agent to another person",
  },
  {
    route: "POST /api/v1/admin/agents/:agentId/owner",
    category: "human-only",
    reason:
      "Transfers ownership of an org's agent to another person on the platform's behalf, as the org's own transfer route",
  },
  // accounts
  {
    route: "GET /api/v1/accounts/:accountId/avatar",
    category: "transport",
    reason: "Redirects to the avatar image for <img>; no agent use",
  },
  // background
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/background-tasks/:taskId/output",
    category: "transport",
    reason: "Streams raw task output bytes",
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
  // components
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
  // channels
  // files (the composer's upload helpers; list, details, usage, add and delete are operations)
  {
    route: "GET /api/v1/orgs/:orgId/files/limits",
    category: "internal",
    reason:
      "The composer's size check for a person's file into a conversation; an agent gets files by file reference, not by uploading",
  },
  {
    route: "DELETE /api/v1/orgs/:orgId/files/:id/draft",
    category: "internal",
    reason:
      "Composer housekeeping: drops a draft the person removed before sending; an agent never holds a draft",
  },
  {
    route: "GET /api/v1/orgs/:orgId/files/:id/content",
    category: "transport",
    reason: "Serves a library file's text bytes for the Files page's preview",
  },
  {
    route: "GET /api/v1/orgs/:orgId/files/:id/download",
    category: "transport",
    reason: "Serves a library file's bytes",
  },
  {
    route: "GET /api/v1/orgs/:orgId/files/:id/previewers",
    category: "transport",
    reason: "Previewer lookup feeding the Files page's viewer",
  },
  {
    route: "GET /api/v1/orgs/:orgId/files/:id/previews/:plugin/:previewerId",
    category: "transport",
    reason: "Serves a rendered library file preview",
  },
  {
    route: "POST /api/v1/orgs/:orgId/files/:id/html-token",
    category: "transport",
    reason: "Mints the HTML document's load token for the Files page",
  },
  // attachments
  {
    route: "GET /api/v1/orgs/:orgId/attachments/:id/download",
    category: "transport",
    reason: "Serves attachment file bytes",
  },
  // conversations
  {
    route: "POST /api/v1/orgs/:orgId/conversations",
    category: "internal",
    reason:
      "Starting a conversation starts a run the person must watch and own; an agent cannot open conversations on their behalf, and the web does it on first send",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversations/groups",
    category: "internal",
    reason:
      "The sidebar groups the same rows available through conversations.list by working location",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/outputs/:outputId",
    category: "transport",
    reason: "Serves archived tool output bytes",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/artifacts/:artifactId/download",
    category: "transport",
    reason: "Serves artifact file bytes",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/artifacts/:artifactId/preview",
    category: "transport",
    reason: "Serves artifact preview bytes",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/files/:fileId/content",
    category: "transport",
    reason: "Serves sandbox file bytes",
  },
  // git gateway (sandbox git credentials spec §5): `GET` / `POST /git/v1/*` is git smart-HTTP for
  // sandboxes, authenticated by run tickets, not an API; it is a raw api-role Fastify route
  // (`git/gateway.route.ts`), not a Nest controller, so it is not listed (like the webhook)
  // devices (personal cloud devices, environments design phase 1)
  // connected machines (environments design phase 2): device sign-in by the program and on the
  // confirmation page. The machine's WebSocket (`GET /device/connect`) is a raw gateway-role
  // route, not a Nest controller, so it is not listed (like the webhook)
  {
    route: "POST /api/v1/device/authorize",
    category: "transport",
    reason:
      "Issues a sign-in code pair to the capybara-device program, which has no credential yet",
  },
  {
    route: "POST /api/v1/device/authorize-local",
    category: "transport",
    reason:
      "Issues a sign-in code pair to the matched capybara-device program, whose existing local devices are replaced only after the program finishes the proposal",
  },
  {
    route: "POST /api/v1/device/finish",
    category: "transport",
    reason:
      "The capybara-device program commits or resolves its staged replacement with the secret it staged and its original credential; the person approved it in the browser",
  },
  {
    route: "POST /api/v1/device/token",
    category: "transport",
    reason: "The capybara-device program polls for its machine credential",
  },
  {
    route: "POST /api/v1/device/logout",
    category: "transport",
    reason: "The capybara-device program gives up its own machine credential on logout",
  },
  {
    route: "GET /api/v1/device/pending/:userCode",
    category: "human-only",
    reason: "Shows the machine behind a code the person read off their own machine",
  },
  {
    route: "GET /api/v1/device/providers",
    category: "human-only",
    reason:
      "Lists the providers that may take the machine behind a code the person read off their own machine, for the confirmation page",
  },
  {
    route: "POST /api/v1/device/confirm",
    category: "human-only",
    reason:
      "Lets a machine run commands for the person; only the person, signed in on the web, confirms it",
  },
  {
    route: "POST /api/v1/device/deny",
    category: "human-only",
    reason: "Refuses a machine's sign-in code on the confirmation page",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/tools",
    category: "internal",
    reason:
      "Titles and key arguments for the web's tool rows, derived from the event log that conversations.events returns",
  },
  {
    route: "POST /api/v1/orgs/:orgId/conversations/:id/messages",
    category: "internal",
    reason:
      "Sending a message to a conversation starts a run in the person's name; runs are started by the person, not by another run",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/queue",
    category: "internal",
    reason:
      "Deprecated message queue the web no longer uses; leftover items drain until the table is dropped",
  },
  {
    route: "POST /api/v1/orgs/:orgId/conversations/:id/queue/resume",
    category: "internal",
    reason:
      "Deprecated message queue the web no longer uses; leftover items drain until the table is dropped",
  },
  {
    route: "PATCH /api/v1/orgs/:orgId/conversations/:id/queue/:itemId",
    category: "internal",
    reason:
      "Deprecated message queue the web no longer uses; leftover items drain until the table is dropped",
  },
  {
    route: "DELETE /api/v1/orgs/:orgId/conversations/:id/queue/:itemId",
    category: "internal",
    reason:
      "Deprecated message queue the web no longer uses; leftover items drain until the table is dropped",
  },
  {
    route: "POST /api/v1/orgs/:orgId/conversations/:id/queue/:itemId/send",
    category: "internal",
    reason: "Deprecated queue item send; sending a message stays with the person",
  },
  // evals
  {
    route: "GET /api/v1/orgs/:orgId/trajectories",
    category: "human-only",
    reason: "Lists other people's conversation trajectories, audited as a human review",
  },
  {
    route: "GET /api/v1/orgs/:orgId/trajectories/:conversationId",
    category: "human-only",
    reason: "Reads a full trajectory of someone's conversation, audited as a human review",
  },
  // extension-points
  // previewers
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/files/:fileId/previewers",
    category: "transport",
    reason: "Previewer lookup feeding the file viewer",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/files/:fileId/previews/:plugin/:previewerId",
    category: "transport",
    reason: "Serves a rendered file preview",
  },
  // shares of conversation files (file sharing spec §10); listing and revoking are operations
  {
    route: "POST /api/v1/orgs/:orgId/conversations/:id/files/:fileId/shares",
    category: "human-only",
    reason: "Publishing a file outside the conversation is a person's act",
  },
  {
    route: "POST /api/v1/orgs/:orgId/shares/:shareId/refresh",
    category: "human-only",
    reason: "Publishing a file outside the conversation is a person's act",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/files/:fileId/shares",
    category: "internal",
    reason: "The right panel's per-file view; conversations.list-shares lists the same shares",
  },
  // shares of library files (file library spec §6)
  {
    route: "POST /api/v1/orgs/:orgId/files/:fileId/shares",
    category: "human-only",
    reason: "Publishing a file outside the library is a person's act",
  },
  {
    route: "GET /api/v1/orgs/:orgId/files/:fileId/shares",
    category: "internal",
    reason: "The Files page's share dialog; conversations.list-shares lists the same shares",
  },
  // the HTML document (file sharing spec §4, §10)
  {
    route: "POST /api/v1/orgs/:orgId/conversations/:id/files/:fileId/html-token",
    category: "transport",
    reason: "Mints the HTML document's load token for the web panel",
  },
  {
    route: "GET /api/v1/html/*",
    category: "transport",
    reason: "Serves a sandboxed HTML document",
  },
  // public share links (file sharing spec §3, §10): the link's code is the authority
  {
    route: "GET /api/v1/s/:code",
    category: "transport",
    reason: "Public share link: the shared file's metadata for the share page",
  },
  {
    route: "GET /api/v1/s/:code/content",
    category: "transport",
    reason: "Public share link: streams the shared snapshot's bytes",
  },
  {
    route: "GET /api/v1/s/:code/text",
    category: "transport",
    reason: "Public share link: the shared text for the share page's preview",
  },
  {
    route: "GET /api/v1/s/:code/inline",
    category: "transport",
    reason: "Public share link: the shared image shown in place",
  },
  {
    route: "GET /api/v1/s/:code/html",
    category: "transport",
    reason: "Public share link: redirects to the sandboxed HTML document",
  },
  {
    route: "POST /api/v1/s/:code/embed-token/:plugin/:previewerId",
    category: "transport",
    reason: "Public share link: a share-scoped embed token for the share page's embed previewer",
  },
  {
    route: "GET /api/v1/s/:code/previews/:plugin/:previewerId",
    category: "transport",
    reason: "Public share link: a view previewer rendered for the shared snapshot",
  },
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
  // health
  { route: "GET /healthz", category: "transport", reason: "Liveness probe for the orchestrator" },
  { route: "GET /readyz", category: "transport", reason: "Readiness probe for the orchestrator" },
  // models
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
  // runtime
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/runs/:runId/draft",
    category: "transport",
    reason: "Streams the in-progress draft of a run",
  },
  {
    route: "GET /api/v1/orgs/:orgId/conversations/:id/stream",
    category: "transport",
    reason: "Server-sent event stream of a conversation",
  },
  // skills
  {
    route: "GET /api/v1/orgs/:orgId/skills/:id/files/content",
    category: "transport",
    reason:
      "Serves a skill file's bytes for the web's preview; the Skill tool reads skill files for the model and skills.list-files lists them",
  },
  {
    route: "GET /api/v1/orgs/:orgId/skills/:id/files/previewers",
    category: "transport",
    reason: "Previewer lookup feeding the skill page's file viewer",
  },
  {
    route: "GET /api/v1/orgs/:orgId/skills/:id/files/previews/:plugin/:previewerId",
    category: "transport",
    reason: "Serves a rendered preview of a skill file",
  },
  {
    route: "POST /api/v1/orgs/:orgId/skill-changes/:id/decide",
    category: "human-only",
    reason: "Decides a proposed skill change",
  },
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
