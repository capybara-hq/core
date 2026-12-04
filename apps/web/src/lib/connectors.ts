import { apiFetch } from "./api";
import type { SetupGuideRef } from "./setup-guides";

/**
 * 内核连接器 API 的类型（`packages/kernel/src/tools/connectors.controller.ts` / `connectors.service.ts`；
 * 只声明界面用到的字段，时间为 JSON 字符串）。Web 层不 import 内核代码。
 */

export type Ownership = "org" | "personal";

/** 令牌端点的客户端认证方式（有客户端密钥时）。 */
export type TokenAuthMethod = "client_secret_basic" | "client_secret_post";

/** 授权码流（个人凭据，经「连接」授权）：端点经 MCP 发现或手填，客户端自动注册（DCR）或手填。 */
export interface OAuthCodeAuth {
  type: "oauth_code";
  ownership: "personal";
  discovery: "mcp" | "manual";
  authorizationUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
  client: "dcr" | "manual";
  tokenAuthMethod?: TokenAuthMethod;
}

/** 客户端凭据流（组织凭据，安装时用客户端换取 token）。 */
export interface OAuthClientAuth {
  type: "oauth_client";
  ownership: "org";
  tokenUrl: string;
  scopes?: string[];
  tokenAuthMethod?: TokenAuthMethod;
}

/** 认证方式：只有类型与非密钥字段，凭据值走 `credential` / 凭据接口。 */
export type ConnectorAuth =
  | { type: "none" }
  | { type: "bearer"; ownership: Ownership }
  | { type: "api_key"; ownership: Ownership; in: "header" | "query"; name: string }
  | { type: "basic"; ownership: Ownership }
  | { type: "headers"; ownership: Ownership; names: string[] }
  | OAuthCodeAuth
  | OAuthClientAuth;

/** 能在界面里手填凭据值的认证方式（不含 none 与 OAuth）。 */
export type AuthType = Exclude<ConnectorAuth["type"], "oauth_code" | "oauth_client">;

/** OAuth 客户端（安装时手填 / 轮换组织客户端）。 */
export interface OAuthClientValue {
  clientId: string;
  clientSecret?: string;
}

/** 凭据值（形状按认证方式）。 */
export type CredentialValue =
  | { token: string }
  | { username: string; password: string }
  | { headers: Record<string, string> }
  | OAuthClientValue;

export type ToolPolicy = "allow" | "ask" | "deny";

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  requiresUserInteraction?: boolean;
}

/** 一份工具定义（复核对比的一侧）。 */
export interface ToolDefinition {
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations | null;
  /** 连接器的路由数据（如 OpenAPI 的方法 / 路径 / 服务器）；读者视图里为 null。 */
  connectorData: Record<string, unknown> | null;
}

export interface ConnectorTool extends ToolDefinition {
  name: string;
  key: string;
  /** The reviewed definition's display title (a human one, e.g. the MCP `title`), or null. */
  title?: string | null;
  status: "enabled" | "disabled" | "pending_review";
  defaultPolicy: ToolPolicy;
  /** 定义不合规时的英文原因（此时工具只能停用）。 */
  issue: string | null;
  /** 远端已不再提供该工具（随之停用）。 */
  missing?: boolean;
  reviewedAt?: string | null;
  /**
   * 定义变化后待复核的新定义（顶层字段是上次复核通过的定义，供对比）。从未复核过的工具（新增待复核、被拒的新工具，
   * `reviewedAt` 为 null）没有旧定义：此处为 null，待复核的定义就在顶层字段里。
   */
  pending?: (ToolDefinition & { specHash: string }) | null;
}

export interface ConnectorSummary {
  id: string;
  slug: string;
  name: string;
  connector: string;
  endpoint: { url?: string } & Record<string, unknown>;
  auth: ConnectorAuth;
  status: "active" | "disabled";
  /**
   * Derived by the kernel on every read: `needs_config` while the org input its auth needs (an
   * OAuth client or an org credential) is absent; such a connector is never called.
   */
  setup: "ready" | "needs_config";
  /** The platform connector template it was made from; null for a custom one (older: absent). */
  platformTemplateId?: string | null;
  /** The icon of the plugin its template came from (an org icon route; null or absent: none). */
  icon?: string | null;
  /** Its own description, set by an org admin (null or absent: none). */
  description?: string | null;
  /**
   * Its platform template's description (the English or only text; null or absent: none, e.g. a
   * custom connector); the pages show it when the connector has no own description.
   */
  templateDescription?: string | null;
  /** The template description's Chinese text; null: `templateDescription` serves both. */
  templateDescriptionZh?: string | null;
  /**
   * Its template's setup guide the org may see, at the item's latest version (setup guides v2
   * spec §9.3); null for a custom connector or a template without one (older: absent).
   */
  setupGuide?: (SetupGuideRef & { version: string }) | null;
  /**
   * The plugin changed the guide's code blocks or checks since the connector was set up (its
   * ack): the version acked and the current one (the notice and 「我已更新应用」); null otherwise.
   */
  guideDrift?: { from: string; to: string } | null;
  /** The git hosts its credential serves in sandboxes; null when it declares none. */
  git: { hosts: { host: string; username: string }[] } | null;
  /** The org's default for git pushes through its credential (the virtual tool `git_push`). */
  gitPushPolicy: ToolPolicy;
  createdAt: string;
  updatedAt: string;
  /**
   * The list only (`GET connectors`): disabled, and the reader may ask an org admin to turn it on
   * ("Ask to turn on"): set only then (never selectable), with the org's pending request for its
   * owning switch, else null.
   */
  requestable?: true;
  pendingRequestId?: string | null;
}

export interface ConnectorDetail extends ConnectorSummary {
  tools: ConnectorTool[];
  /** 当前用户视角的凭据状态；`ownership` 为 null 表示无需凭据。 */
  credential: { ownership: Ownership | null; status: "connected" | "missing" };
  /** An `oauth_code` connector read by an admin: the redirect URI (null without a public URL). */
  oauthCallbackUrl?: string | null;
}

export interface ToolIssue {
  name: string;
  reason: string;
}

/** 连接器：MCP（Streamable HTTP）或 OpenAPI 文档。 */
export type ConnectorKind = "mcp" | "openapi";

/** MCP：端点 URL；OpenAPI：文档 URL 或文档正文（二选一）、可选 baseUrl 与勾选的操作。 */
export type ConnectorEndpoint =
  | { url: string; headers?: Record<string, string> }
  | { specUrl?: string; specText?: string; baseUrl?: string; operations?: string[] };

export interface CreateConnectorInput {
  name: string;
  slug?: string;
  connector: string;
  endpoint: ConnectorEndpoint;
  auth: ConnectorAuth;
  credential?: CredentialValue;
  /** The connector's own description (plain text, ≤ {@link CONNECTOR_DESCRIPTION_MAX}). */
  description?: string;
}

/** Upper bound on a connector's own description (the kernel's `CONNECTOR_DESCRIPTION_MAX`). */
export const CONNECTOR_DESCRIPTION_MAX = 1024;

/** 远端描述里声明的认证方式（向导据此预填）。 */
export type AuthHint = { scheme: string; description?: string } & (
  | { type: "bearer" }
  | { type: "basic" }
  | { type: "api_key"; in: "header" | "query"; name: string }
  | { type: "oauth_client"; tokenUrl: string; scopes: string[] }
  | { type: "oauth_code"; authorizationUrl: string; tokenUrl: string; scopes: string[] }
);

/** 远端描述里的一个操作（OpenAPI operation）。 */
export interface ConnectorOperation {
  id: string;
  method: string;
  path: string;
  summary?: string;
}

/** 预览里的一个工具（与安装后的工具同形的子集）。 */
export interface ToolPreview {
  name: string;
  key: string;
  description: string;
  annotations: ToolAnnotations | null;
  defaultPolicy: ToolPolicy;
  issue: string | null;
}

/** 预览（不落库）：`tools` 为 null 表示没有列工具（未给认证、缺凭据、OAuth 授权码流）。 */
export interface ConnectorPreview {
  tools: ToolPreview[] | null;
  issues: ToolIssue[];
  authHints: AuthHint[];
  operations?: ConnectorOperation[];
}

export interface PreviewConnectorInput {
  name?: string;
  slug?: string;
  connector: string;
  endpoint: ConnectorEndpoint;
  auth?: ConnectorAuth;
  credential?: CredentialValue;
}

export interface UpdateConnectorInput {
  name?: string;
  status?: "active" | "disabled";
  tools?: Record<string, { status?: "enabled" | "disabled" }>;
  /** The connector's own description; null clears it. */
  description?: string | null;
  /**
   * Endpoint fields of a connector made from a template, only at the paths its template lets the
   * org edit (`editableEndpoint`); merged onto the stored endpoint (400 at any other path).
   */
  endpoint?: Record<string, unknown>;
}

/**
 * The connector's template description in the reader's language (zh: its Chinese text when it has
 * one), null without one.
 */
export const templateDescriptionOf = (c: ConnectorSummary, locale: string): string | null => {
  const text =
    locale === "zh" ? (c.templateDescriptionZh ?? c.templateDescription) : c.templateDescription;
  return text === null || text === undefined || text === "" ? null : text;
};

/**
 * The description a connector shows: its own when an org admin set one, else its template's in the
 * reader's language, else null.
 */
export const connectorDescriptionOf = (c: ConnectorSummary, locale: string): string | null =>
  c.description ? c.description : templateDescriptionOf(c, locale);

/** 需要凭据的认证方式的归属；`none` 为 null。 */
export const ownershipOf = (auth: ConnectorAuth): Ownership | null =>
  auth.type === "none" ? null : auth.ownership;

/** 当前组织中能否管理连接器（`connectors.manage`：管理员起；只用于决定是否显示管理入口，最终由内核判定）。 */
/** The connectors that need each person's own credential (`/account/connections` lists them). */
export const personalConnectors = (connectors: ConnectorSummary[]): ConnectorSummary[] =>
  connectors.filter((a) => a.auth.type !== "none" && a.auth.ownership === "personal");

export function canManageConnectors(me: {
  currentOrgId: string | null;
  memberships: { orgId: string; role: string }[];
}): boolean {
  const role = me.memberships.find((m) => m.orgId === me.currentOrgId)?.role;
  return role === "admin" || role === "owner";
}

const base = (orgId: string) => `/api/v1/orgs/${encodeURIComponent(orgId)}/connectors`;
const one = (orgId: string, connectorId: string) =>
  `${base(orgId)}/${encodeURIComponent(connectorId)}`;

/** A connector's icon (its template's or plugin's; 404 when it shows none, or is gone). */
export const connectorIconUrl = (orgId: string, connectorId: string) =>
  `${one(orgId, connectorId)}/icon`;

export const listConnectors = (orgId: string) =>
  apiFetch<{ connectors: ConnectorSummary[] }>(base(orgId));

/** A connector kind the org can create connectors of, and the plugin providing it. */
export interface AvailableConnectorKind {
  kind: string;
  plugin: string;
}

/** The connector kinds whose extension is enabled in the org (org admins). */
export const listConnectorKinds = (orgId: string) =>
  apiFetch<{ kinds: AvailableConnectorKind[] }>(`${base(orgId)}/kinds`);

/** The kinds of `available` the install wizard can build an endpoint for, MCP first. */
export const wizardKinds = (available: readonly AvailableConnectorKind[]): ConnectorKind[] =>
  (["mcp", "openapi"] as const).filter((k) => available.some((a) => a.kind === k));

export const previewConnector = (orgId: string, input: PreviewConnectorInput) =>
  apiFetch<ConnectorPreview>(`${base(orgId)}/preview`, {
    method: "POST",
    body: JSON.stringify(input),
  });

/** 复核待复核的工具：approve 采用新定义并启用，reject 停用并保留旧定义。 */
export const reviewTool = (
  orgId: string,
  connectorId: string,
  name: string,
  action: "approve" | "reject",
) =>
  apiFetch<{ connector: ConnectorDetail }>(
    `${one(orgId, connectorId)}/tools/${encodeURIComponent(name)}/review`,
    {
      method: "POST",
      body: JSON.stringify({ action }),
    },
  );

export const getConnector = (orgId: string, connectorId: string) =>
  apiFetch<{ connector: ConnectorDetail }>(one(orgId, connectorId));

export const createConnector = (orgId: string, input: CreateConnectorInput) =>
  apiFetch<{ connector: ConnectorDetail; issues: ToolIssue[] }>(base(orgId), {
    method: "POST",
    body: JSON.stringify(input),
  });

export const updateConnector = (orgId: string, connectorId: string, input: UpdateConnectorInput) =>
  apiFetch<{ connector: ConnectorDetail }>(one(orgId, connectorId), {
    method: "PATCH",
    body: JSON.stringify(input),
  });

/**
 * 「我已更新应用」: records the template's current guide as the one the connector is set up with.
 * `hash` is the admin hash of the guide shown; 409 `connector.guide_changed` when it moved on.
 */
export const ackConnectorGuide = (orgId: string, connectorId: string, hash: string) =>
  apiFetch<{ connector: ConnectorDetail }>(`${one(orgId, connectorId)}/guide-ack`, {
    method: "POST",
    body: JSON.stringify({ hash }),
  });

export const deleteConnector = (orgId: string, connectorId: string) =>
  apiFetch<void>(one(orgId, connectorId), { method: "DELETE" });

export const refreshConnector = (orgId: string, connectorId: string) =>
  apiFetch<{ connector: ConnectorDetail; issues: ToolIssue[] }>(
    `${one(orgId, connectorId)}/refresh`,
    {
      method: "POST",
    },
  );

export const setOrgCredential = (orgId: string, connectorId: string, value: CredentialValue) =>
  apiFetch<void>(`${one(orgId, connectorId)}/credentials/org`, {
    method: "PUT",
    body: JSON.stringify(value),
  });

export const setMyCredential = (orgId: string, connectorId: string, value: CredentialValue) =>
  apiFetch<void>(`${one(orgId, connectorId)}/credentials/me`, {
    method: "PUT",
    body: JSON.stringify(value),
  });

/** One tool on the viewer's 权限 sheet (kernel `MemberToolPolicyView`). */
export interface MemberToolPolicy {
  name: string;
  key: string;
  title: string | null;
  description: string;
  /** What applies without the viewer's setting (the org default). */
  defaultPolicy: ToolPolicy;
  annotationPolicy: "allow" | "ask";
  /** The viewer's own setting (null: the default). */
  policy: ToolPolicy | null;
  /** Locked by the org: denied whatever the viewer sets. */
  locked: "disabled" | "org_deny" | null;
}

/** One standing push decision of the viewer for one repository (kernel `MemberGitPushGrant`). */
export interface MemberGitPushGrant {
  /** `git_push:<host>/<owner>/<repo>`: the key that clears it. */
  name: string;
  host: string;
  repo: string;
  policy: ToolPolicy;
}

/** The viewer's Permissions sheet (kernel `MemberPolicySheet`). */
export interface MemberPolicySheet {
  tools: MemberToolPolicy[];
  /** The org's push default and the viewer's push decisions; null without git hosts. */
  gitPush: { orgDefault: ToolPolicy; grants: MemberGitPushGrant[] } | null;
}

/** The viewer's own tool policies for their connection of a personal connector. */
export const getMyToolPolicies = (orgId: string, connectorId: string) =>
  apiFetch<MemberPolicySheet>(`${one(orgId, connectorId)}/tool-policies/me`);

/** Sets (or, with null, clears) the viewer's own policies for some tools; answers the sheet. */
export const setMyToolPolicies = (
  orgId: string,
  connectorId: string,
  tools: Record<string, ToolPolicy | null>,
) =>
  apiFetch<MemberPolicySheet>(`${one(orgId, connectorId)}/tool-policies/me`, {
    method: "PUT",
    body: JSON.stringify({ tools }),
  });

/** Sets the org's default git push policy of a connector that declares git hosts (org admins). */
export const setGitPushPolicy = (orgId: string, connectorId: string, policy: ToolPolicy) =>
  apiFetch<{ connector: ConnectorDetail }>(`${one(orgId, connectorId)}/git-push-policy`, {
    method: "PUT",
    body: JSON.stringify({ policy }),
  });

/**
 * Starts OAuth for a connector: the authorization server's address to navigate to; `returnTo` is
 * the site path to come back to. With `handoff` (a shell's browser handoff), the kernel answers a
 * single-use `handoffUrl` for the system browser instead.
 */
export const connectConnector = (
  orgId: string,
  connectorId: string,
  returnTo: string,
  handoff?: { returnScheme?: string },
) =>
  apiFetch<{ authorizationUrl: string } | { handoffUrl: string }>(
    `${one(orgId, connectorId)}/connect`,
    {
      method: "POST",
      body: JSON.stringify(handoff === undefined ? { returnTo } : { returnTo, handoff }),
    },
  );

export const clearMyCredential = (orgId: string, connectorId: string) =>
  apiFetch<void>(`${one(orgId, connectorId)}/credentials/me`, { method: "DELETE" });

/** 连接器提供的提示模板（`/连接器:提示名` 斜杠命令）。 */
export interface ConnectorPrompt {
  connectorId: string;
  connectorSlug: string;
  connectorName: string;
  name: string;
  title?: string;
  description?: string;
  arguments: { name: string; description?: string; required?: boolean }[];
}

/** 连接器提供的资源（`@` 引用）。 */
export interface ConnectorResource {
  connectorId: string;
  connectorSlug: string;
  connectorName: string;
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

/** 列表时不可用的连接器：当前用户未连接个人凭据，或连接失败。 */
export interface ConnectorUnavailable {
  connectorId: string;
  connectorName: string;
  reason: "not_connected" | "failed";
}

export const listConnectorPrompts = (orgId: string) =>
  apiFetch<{ prompts: ConnectorPrompt[]; unavailable: ConnectorUnavailable[] }>(
    `${base(orgId)}/prompts`,
  );

/** 按参数渲染提示模板为文本（放进输入框，由用户发送）。 */
export const renderConnectorPrompt = (
  orgId: string,
  connectorId: string,
  name: string,
  args: Record<string, string>,
) =>
  apiFetch<{ text: string }>(`${one(orgId, connectorId)}/prompts/${encodeURIComponent(name)}`, {
    method: "POST",
    body: JSON.stringify({ arguments: args }),
  });

/**
 * One connector's resources for the `@` menu's second level (composer inline tokens spec §4, §5):
 * one session on that connector; `query` (trimmed, non-empty) filters on the kernel. UI templates
 * and empty resources are not listed.
 */
export const listConnectorResources = (orgId: string, connectorId: string, query = "") => {
  const q = new URLSearchParams({ connectorId });
  if (query !== "") q.set("query", query);
  return apiFetch<{ resources: ConnectorResource[] }>(`${base(orgId)}/resources?${q.toString()}`);
};

/**
 * A connector the `@` menu offers for an agent (kernel `MentionableConnector`, composer inline
 * tokens spec §4): the org's live connectors the agent is offered tools of, and the ones waiting
 * for setup (`needs_config`, drawn disabled). `icon` is the kernel icon URL (null: the initial);
 * `credential` is the viewer's own credential for a personal one; `resources`: the agent may read
 * its resources (the row's second level). `descriptionZh`: the template's Chinese description,
 * when `description` is the template's English one.
 */
export interface MentionableConnector {
  id: string;
  slug: string;
  name: string;
  description?: string;
  descriptionZh?: string;
  icon: string | null;
  state: "ready" | "needs_config";
  credential: "connected" | "missing" | "none";
  toolCount: number;
  resources: boolean;
}

export const listMentionableConnectors = (orgId: string, agentId: string) =>
  apiFetch<{ connectors: MentionableConnector[] }>(
    `/api/v1/orgs/${encodeURIComponent(orgId)}/agents/${encodeURIComponent(agentId)}/mentionable-connectors`,
  );

/** The row's line in the person's language: the Chinese template description for zh when given. */
export const mentionableDescriptionOf = (
  c: MentionableConnector,
  locale: string,
): string | undefined => (locale === "zh" && c.descriptionZh ? c.descriptionZh : c.description);
