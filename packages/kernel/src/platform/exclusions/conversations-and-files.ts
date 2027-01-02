import type { Exclusion } from "./types.js";

/** Conversation, agent, file, share, device sign-in, eval, runtime, and skill route exclusions. */
export const CONVERSATIONS_AND_FILES_EXCLUSIONS: readonly Exclusion[] = [
  {
    route: "GET /api/v1/orgs/:orgId/direct-chat",
    category: "human-only",
    reason: "Personal first-message model and connector picker for an interactive session.",
  },
  {
    route: "POST /api/v1/orgs/:orgId/conversations/:id/read-position",
    category: "human-only",
    reason: "Only the interactive owner's UI can report seeing a reply.",
  },
  {
    route: "GET /api/v1/orgs/:orgId/me/sidebar-pins",
    category: "human-only",
    reason: "Personal sidebar pin list for an interactive session.",
  },
  {
    route: "PUT /api/v1/orgs/:orgId/me/sidebar-pins/:kind/:id",
    category: "human-only",
    reason: "Personal sidebar pin toggle for an interactive session.",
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
    route: "POST /api/v1/orgs/:orgId/conversations/:id/local-sends/:messageId/cancel",
    category: "human-only",
    reason: "Only the signed-in owner can cancel an individual offline follow-up.",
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
];
