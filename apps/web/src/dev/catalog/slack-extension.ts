import type {
  AdminExtension,
  ChannelConnectionSummary,
  DeploymentConfigView,
} from "../../lib/admin-extensions";
import type { DirectorySyncOrgRow, DirectorySyncState } from "../../lib/directory";
import type { OrgOverrideView } from "../../lib/extensions";
import type { JsonSchema } from "../../lib/json-schema";

/**
 * Slack as the multi-capability extension pages spec draws it (§1): a channel, a login and a
 * directory in one extension. Its deployment fields carry `x-ui.capability` hints: the login's
 * three fields, the directory object, and the API base URL that both read (共用设置). The catalog
 * pages `pages/platform-slack-extension`, `pages/platform-slack-login-sheet` and
 * `pages/org-slack-extension` draw from these.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */

export const SLACK = "slack";
export const SLACK_PROVIDES = ["channel@1", "identity-source@1", "directory@1"];
const T = "2026-12-04T09:30:00.000Z";

const DIRECTORY: JsonSchema = {
  type: "object",
  title: "通讯录",
  "x-ui": { capability: "directory@1" },
  properties: {
    token: { type: "string", title: "Bot token", "x-secret": true },
    teamId: { type: "string", title: "Team ID" },
  },
};

const SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    apiUrl: {
      type: "string",
      title: "API 地址",
      format: "uri",
      "x-ui": { capability: ["identity-source@1", "directory@1"] },
    },
    openidUrl: {
      type: "string",
      title: "OpenID 地址",
      format: "uri",
      "x-ui": { capability: "identity-source@1" },
    },
    clientId: { type: "string", title: "Client ID", "x-ui": { capability: "identity-source@1" } },
    clientSecret: {
      type: "string",
      title: "Client secret",
      "x-secret": true,
      "x-ui": { capability: "identity-source@1" },
    },
    directory: DIRECTORY,
  },
};

const field = (
  path: string,
  level: "platform" | "override",
  extra: Partial<DeploymentConfigView["fields"][number]>,
): DeploymentConfigView["fields"][number] => ({
  path,
  secret: false,
  hot: true,
  source: "db",
  readonly: false,
  level,
  ...extra,
});

export const SLACK_CONFIG: DeploymentConfigView = {
  plugin: SLACK,
  displayName: { zh: "Slack", en: "Slack" },
  version: "1.2.0",
  configurable: true,
  schema: SCHEMA,
  fields: [
    field("apiUrl", "platform", { value: "https://slack.com/api" }),
    field("openidUrl", "platform", { value: "https://slack.com/openid/connect" }),
    field("clientId", "platform", { value: "4012.77" }),
    field("clientSecret", "platform", { secret: true, set: true }),
    field("directory.token", "override", { secret: true, set: true }),
    field("directory.teamId", "override", { value: "T0123ABCD" }),
  ],
  valid: true,
  validated: true,
  issues: [],
};

/** Slack as the deployment lists it, from `base` (the catalog's extension factory). */
export const slackExtension = (base: AdminExtension): AdminExtension => ({
  ...base,
  provides: SLACK_PROVIDES,
  permissions: [
    {
      category: "provides",
      sensitive: false,
      items: SLACK_PROVIDES,
      entries: SLACK_PROVIDES.map((value) => ({ value, sensitive: false })),
    },
  ],
});

export const SLACK_CHANNEL_SUMMARY: ChannelConnectionSummary = {
  connections: 9,
  orgs: 4,
  failing: [
    {
      orgId: "o3",
      orgName: "Initech",
      connectionId: "ch7",
      name: "Sales bot",
      lastError: "invalid_auth",
    },
  ],
};

export const SLACK_DIRECTORY_ORGS: { items: DirectorySyncOrgRow[]; truncated: boolean } = {
  items: [
    {
      orgId: "o1",
      orgName: "Acme",
      config: { kind: "platform" },
      people: 128,
      lastFinishedAt: T,
      lastOutcome: "synced",
      lastErrorCode: null,
      lastError: null,
    },
    {
      orgId: "o2",
      orgName: "Globex",
      config: { kind: "own", since: "2026-11-20T08:00:00.000Z" },
      people: 46,
      lastFinishedAt: T,
      lastOutcome: "failed",
      lastErrorCode: "list_failed",
      lastError: "slack: not_authed",
    },
    {
      orgId: "o3",
      orgName: "Initech",
      config: { kind: "platform" },
      people: 73,
      lastFinishedAt: T,
      lastOutcome: "partial",
      lastErrorCode: "member_failures",
      lastError: null,
    },
    {
      orgId: "o4",
      orgName: "Umbrella",
      config: { kind: "platform" },
      people: 19,
      lastFinishedAt: T,
      lastOutcome: "synced",
      lastErrorCode: null,
      lastError: null,
    },
  ],
  truncated: false,
};

/** The org's view of Slack's overridable fields (the directory), following the platform. */
export const SLACK_ORG_OVERRIDES: OrgOverrideView = {
  state: "following",
  valid: true,
  issues: [],
  schema: {
    type: "object",
    properties: { directory: DIRECTORY },
  },
  fields: [
    { path: "directory.token", secret: true, platform: { set: true } },
    { path: "directory.teamId", secret: false, platform: { value: "T0123ABCD" } },
  ],
};

/** This org's last directory run: failed, the raw text one click away. */
export const SLACK_ORG_SYNC: DirectorySyncState = {
  orgId: "o1",
  plugin: SLACK,
  runningSince: null,
  running: false,
  lastStartedAt: T,
  lastFinishedAt: T,
  lastTrigger: "schedule",
  lastOutcome: "failed",
  lastCounts: null,
  lastErrorCode: "list_failed",
  lastError: "slack: not_authed (team T0123ABCD)",
  lastSuccessAt: "2026-12-03T09:30:00.000Z",
  consecutiveFailures: 2,
  people: 128,
};
