import type { JsonSchema } from "../../src/lib/json-schema";

/**
 * Slack's deployment config as the multi-capability extension pages spec draws it: the login
 * fields hinted for `identity-source@1`, the directory object for `directory@1`, and the API base
 * URL read by both (a shared field). The channel takes no deployment field.
 */
export const SLACK_PROVIDES = ["channel@1", "identity-source@1", "directory@1"];

const API_URL: JsonSchema = {
  type: "string",
  "x-ui": { capability: ["identity-source@1", "directory@1"] },
};

export const SLACK_DIRECTORY: JsonSchema = {
  type: "object",
  "x-ui": { capability: "directory@1" },
  properties: {
    teamId: { type: "string" },
    interval: { type: "integer" },
  },
};

export const SLACK_API_URL = API_URL;

export const SLACK_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    apiUrl: API_URL,
    openidUrl: { type: "string", "x-ui": { capability: "identity-source@1" } },
    clientId: { type: "string", "x-ui": { capability: "identity-source@1" } },
    clientSecret: {
      type: "string",
      "x-secret": true,
      "x-ui": { capability: "identity-source@1" },
    },
    directory: SLACK_DIRECTORY,
  },
};

const SHA = "a".repeat(64);
const T = "2026-12-01T08:00:00.000Z";

/** Slack as `/api/v1/admin/extensions` lists it: running on two healthy replicas. */
export const slackAdminExtension = (over: Record<string, unknown> = {}) => ({
  name: "slack",
  displayName: { zh: "Slack", en: "Slack" },
  provides: SLACK_PROVIDES,
  version: "1.4.0",
  source: "install",
  installSource: "file",
  sha256: SHA,
  status: "enabled",
  desired: { version: "1.4.0", sha256: SHA, state: "enabled" },
  replicas: ["web-1", "web-2"].map((replicaId) => ({
    replicaId,
    version: "1.4.0",
    state: "loaded",
    reason: null,
    detail: null,
    heartbeatAt: T,
  })),
  permissions: [
    {
      category: "provides",
      sensitive: false,
      items: SLACK_PROVIDES,
      entries: SLACK_PROVIDES.map((value) => ({ value, sensitive: false })),
    },
  ],
  added: [],
  addedItems: [],
  warnings: [],
  removed: [],
  reviewHash: "0123456789abcdef",
  sensitive: false,
  snapshot: { version: "1.4.0", approvedAt: T, approvedBy: "a1", source: "web" },
  configurable: true,
  configValid: true,
  removable: true,
  required: false,
  ...over,
});

const field = (path: string, level: "platform" | "override", extra: Record<string, unknown>) => ({
  path,
  secret: false,
  hot: false,
  source: "db",
  readonly: false,
  level,
  ...extra,
});

/** Slack's deployment config view: the login fields platform-only, the directory overridable. */
export const SLACK_CONFIG = {
  plugin: "slack",
  version: "1.4.0",
  configurable: true,
  schema: SLACK_SCHEMA,
  fields: [
    field("apiUrl", "platform", { value: "https://slack.com/api" }),
    field("openidUrl", "platform", { value: "https://slack.com/openid" }),
    field("clientId", "platform", { value: "c1" }),
    field("clientSecret", "platform", { secret: true, set: true }),
    field("directory.teamId", "override", { value: "T1" }),
    field("directory.interval", "override", { value: 60 }),
  ],
  valid: true,
  validated: true,
  issues: [],
};

/** Slack's connections across orgs: five in three orgs, one failing. */
export const SLACK_CHANNEL_SUMMARY = {
  connections: 5,
  orgs: 3,
  failing: [
    {
      orgId: "o2",
      orgName: "Globex",
      connectionId: "ch9",
      name: "Sales bot",
      lastError: "invalid_auth",
    },
  ],
};

/** Every org's directory sync: one fine, one failed (it keeps its own copy), one partial. */
export const SLACK_DIRECTORY_ORGS = {
  items: [
    {
      orgId: "o1",
      orgName: "Acme",
      config: { kind: "platform" },
      people: 42,
      lastFinishedAt: T,
      lastOutcome: "synced",
      lastErrorCode: null,
      lastError: null,
    },
    {
      orgId: "o2",
      orgName: "Globex",
      config: { kind: "own", since: T },
      people: 7,
      lastFinishedAt: T,
      lastOutcome: "failed",
      lastErrorCode: "list_failed",
      lastError: "not_authed",
    },
    {
      orgId: "o3",
      orgName: "Initech",
      config: { kind: "platform" },
      people: 12,
      lastFinishedAt: T,
      lastOutcome: "partial",
      lastErrorCode: "member_failures",
      lastError: null,
    },
  ],
  next: null,
};

/** Slack as a login method (`/api/v1/admin/login-sources`). */
export const SLACK_LOGIN_SOURCE = {
  plugin: "slack",
  label: { zh: "Slack", en: "Slack" },
  enabled: true,
  signUp: "link",
  trustedTenants: [],
  available: true,
  needsConfig: false,
  callbackUrl: "https://cap.example.com/api/v1/auth/sso/slack/callback",
};
