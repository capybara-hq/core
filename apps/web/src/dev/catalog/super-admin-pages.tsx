"use client";

import { AppShell, PageLevelContext } from "@capybara-hq/design";
import { PLUGIN_ICON_FIXTURE } from "@capybara-hq/design/fixtures";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import AdminAgentView from "../../app/(app)/admin/agents/[id]/view";
import AdminAgentTemplateView from "../../app/(app)/admin/agents/templates/[id]/view";
import AdminAgentTemplatesView from "../../app/(app)/admin/agents/templates/view";
import AdminAuditView from "../../app/(app)/admin/audit/view";
import {
  PlatformLoginMethodsView,
  PlatformProvidersView,
  PlatformWebToolsView,
} from "../../app/(app)/admin/capabilities/[section]/view";
import AdminModelProviderView from "../../app/(app)/admin/capabilities/models/[plugin]/view";
import AdminModelsView from "../../app/(app)/admin/capabilities/view";
import SourcesView from "../../app/(app)/admin/marketplace/sources/view";
import MarketplaceView from "../../app/(app)/admin/marketplace/view";
import AdminOrgsView from "../../app/(app)/admin/orgs/view";
import PluginDetailView from "../../app/(app)/admin/plugins/[itemId]/view";
import AdminDeploymentExtensionView from "../../app/(app)/admin/plugins/extensions/[name]/view";
import PlatformExtensions from "../../app/(app)/admin/plugins/extensions/view";
import PermissionInventoryView from "../../app/(app)/admin/plugins/inventory/view";
import PendingView from "../../app/(app)/admin/plugins/pending/view";
import AdminPluginsView from "../../app/(app)/admin/plugins/view";
import PushView from "../../app/(app)/admin/push/view";
import AdminSettingsView from "../../app/(app)/admin/settings/view";
import PlatformStorageView from "../../app/(app)/admin/storage/view";
import { ADMIN_PAGES as NAV } from "../../components/admin-nav";
import { LoginMethodSheet } from "../../components/LoginMethodSheet";
import { pathLevel } from "../../components/shell/levels";
import { useAdminGroups } from "../../components/shell/nav";
import { type Session, SessionContext } from "../../components/shell/session";
import { ADMIN_ORG_BLANK, type AdminOrg, type DeploymentSettings } from "../../lib/admin";
import type { AdminExtension, DeploymentConfigView } from "../../lib/admin-extensions";
import type { AdminAgentDetail } from "../../lib/admin-items";
import type { PermissionInventory, PermissionStatus } from "../../lib/admin-permission-inventory";
import { PLATFORM_AUDIT_BLANK } from "../../lib/audit-filters";
import type { PlatformCapabilityPoint } from "../../lib/capability-policy";
import type {
  CatalogItem,
  CatalogItemDetail,
  Marketplace,
  MarketplaceEntry,
} from "../../lib/catalog";
import type { ComponentVersion, PlatformComponent } from "../../lib/components";
import type { LoginSource } from "../../lib/login-sources";
import type { AdminModels } from "../../lib/models";
import { pagedArgsOf, pagedUrlOf } from "../../lib/paged-url";
import {
  adminExtensionOrgCountsQuery,
  adminExtensionQuery,
  adminExtensionsQuery,
  adminModelsQuery,
  adminOrgsPageQuery,
  adminOrgsQuery,
  adminPurposesQuery,
  browserKillQuery,
  browserKillsQuery,
  catalogItemQuery,
  catalogItemsQuery,
  channelSummaryQuery,
  deploymentRequestsQuery,
  deploymentSettingsQuery,
  extensionConfigQuery,
  extensionOrgOverridesQuery,
  loginSourcesQuery,
  marketplaceEntriesQuery,
  marketplacesQuery,
  pendingPluginsQuery,
  permissionInventoryQuery,
  platformAuditActorsQuery,
  platformAuditQuery,
} from "../../lib/query/admin";
import { adminAgentQuery } from "../../lib/query/admin-items";
import {
  platformCapabilityQuery,
  platformPointDefaultsQuery,
  platformStorageQuery,
} from "../../lib/query/capability-admin";
import { adminComponentsQuery, componentVersionsQuery } from "../../lib/query/components";
import { platformDirectoryOrgsQuery } from "../../lib/query/directory";
import { deploymentGuidesQuery } from "../../lib/query/setup";
import { meQuery } from "../../lib/query/shell";
import { OFF_RETENTION } from "../../lib/retention";
import type { Me } from "../../lib/session";
import { AUDIT } from "./admin-pages";
import { browserKillReport, browserKillSummary } from "./browser-kill-fixture";
import { COMMANDS, firstPage } from "./fixtures";
import { ME, ORG, RECENT, seeded, T } from "./member-pages";
import type { SuperAdminPage } from "./routes";
import { sidebarProps } from "./shell-fixture";
import {
  SLACK,
  SLACK_CHANNEL_SUMMARY,
  SLACK_CONFIG,
  SLACK_DIRECTORY_ORGS,
  slackExtension,
} from "./slack-extension";

/**
 * `/dev/ui/pages/platform-<page>`: super admin pages (a list of agent templates with the owner
 * scope chips, one template's detail, the deployment settings form, and the Plugins surface: the
 * installed list with its Deployment extensions, a plugin package's page (its 组件 and 权限 tabs),
 * its extension's page and a deployment extension's page (plugin package and extension spec §1),
 * the platform audit log with one filter set, its
 * search leading the filter row, and the orgs table, its search alone above it) drawn from a seeded
 * query cache in the admin console's shell, for the sizing audit of the responsive matrix
 * (`visual/responsive.spec.ts`). The console is desktop-only on touch, so the matrix draws them
 * with a fine pointer at every width.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */

const SUPER_ME: Me = {
  ...ME,
  account: { ...ME.account, isSuperAdmin: true },
};

const SESSION: Session = { me: SUPER_ME, reload: async () => {}, switchOrg: async () => {} };

const TEMPLATE_ID = "tpl1";
const AGENT_ID = "ag1";

/**
 * One agent of the org (`/admin/agents/<id>`): connectors in every state, one with its plugin's
 * icon and the rest without, pending connectors and every kind of sub-agent.
 */
const AGENT = {
  id: AGENT_ID,
  orgId: ORG,
  orgName: "Acme",
  name: "Research analyst",
  avatar: null,
  ownerAccountId: ME.account.id,
  ownerName: ME.account.displayName,
  ownerAvatarUrl: null,
  needsReassignment: false,
  visibility: "org",
  createdFrom: { templateId: TEMPLATE_ID, name: "Research analyst" },
  skillsOff: 1,
  updatedAt: RECENT,
  createdAt: T,
  versions: 3,
  memberIds: null,
  profile: {
    description: "Collects sources and writes cited briefs.",
    quickActions: [{ label: "Summarize this week's tickets" }],
  },
  definition: {
    name: "Research analyst",
    instructions: "Collect sources, then write a cited brief.",
    model: { provider: "polaris-models", model: "polaris-pro" },
    fallback: null,
    pendingConnectors: [
      { key: "linear", label: "Linear", source: { template: "linear" } },
      {
        key: "wiki",
        label: "Internal wiki",
        source: {
          needs: {
            protocol: "mcp",
            endpoint: "https://wiki.example.com/mcp",
            tools: [],
            label: "Wiki",
          },
        },
      },
    ],
    subagents: {
      general: true,
      templates: ["research-core:fact-checker"],
      inline: [{ name: "Citation formatter", description: "", instructions: "" }],
      agents: [{ agentId: "ag2", as: "support-triage", description: "" }],
    },
  },
  skills: [
    { id: "s1", name: "web-research", scope: "org" },
    { id: "s2", name: "citations", scope: "agent" },
  ],
  connectors: [
    {
      id: "c1",
      name: "GitHub",
      slug: "github",
      status: "active",
      setup: "ready",
      icon: PLUGIN_ICON_FIXTURE,
    },
    { id: "c2", name: "Jira", slug: "jira", status: "active", setup: "needs_config", icon: null },
    { id: "c3", name: "Notion", slug: "notion", status: "disabled", setup: "ready", icon: null },
    {
      id: "c4",
      name: "客户知识库",
      slug: "kb_customer_internal",
      status: "active",
      setup: "ready",
      icon: null,
    },
  ],
} as unknown as AdminAgentDetail;

const TEMPLATES: PlatformComponent[] = [
  ["tpl1", "Research analyst", "Collects sources and writes cited briefs.", "all", "platform"],
  [
    "tpl2",
    "Support triage",
    "Sorts incoming requests and drafts first replies.",
    "optional",
    "platform",
  ],
  ["tpl3", "客户成功助手", "Keeps account notes and prepares renewal summaries.", "named", "org"],
  ["tpl4", "Ledger matcher", "Matches invoices to payments.", "all", "platform"],
].map(([id, name, description, scope, owner]) => ({
  kind: "agent_template",
  id: id as string,
  name: name as string,
  description: description as string,
  plugin: owner === "platform" ? "templates-core" : null,
  itemId: owner === "platform" ? "item-templates-core" : null,
  owner: owner === "platform" ? { kind: "platform" } : { kind: "org", orgId: ORG, name: "Acme" },
  shareable: owner === "org",
  promoted: false,
  builtin: false,
  scopeMode: "follow",
  scope: scope as PlatformComponent["scope"],
  orgs: scope === "named" ? [ORG] : [],
  disabled: false,
  pluginStopped: false,
  shownToOthers: owner === "org",
  version: "1.2.0",
  onIn: [ORG],
})) as PlatformComponent[];

const VERSIONS: ComponentVersion[] = [
  { version: "1.2.0", catalogVersion: "1.2.0", updatedOnOwn: false, createdAt: RECENT },
  { version: "1.1.0", catalogVersion: "1.1.0", updatedOnOwn: false, createdAt: T },
];

const ORGS: AdminOrg[] = [
  { id: ORG, slug: "acme", name: "Acme", createdAt: T, memberCount: 12 },
  { id: "o2", slug: "globex", name: "Globex", createdAt: T, memberCount: 4 },
];

const SETTINGS: DeploymentSettings = {
  officialPublisherProof: "require",
  retention: OFF_RETENTION,
  orgCreation: "super_admin",
  runConcurrencyOverrides: {},
  priceCurrency: "USD",
  sandboxLimitOverrides: {},
  customConnectors: "allow",
  customSkills: "allow",
  uiTheme: { id: null },
  externalSharing: { value: "allow", source: "default" },
  shareMaxExpiryDays: { value: 30, source: "default" },
  htmlRenderCdnAllowlist: ["https://cdn.jsdelivr.net"],
  promptSuggestions: "on",
};

const LOGIN_SOURCES: LoginSource[] = [
  {
    plugin: "slack",
    label: { zh: "Slack", en: "Slack" },
    enabled: true,
    signUp: "link",
    trustedTenants: [],
    available: true,
    needsConfig: false,
    callbackUrl: "https://capybara.example.com/api/v1/auth/sso/slack/callback",
  },
  {
    plugin: "lark",
    label: { zh: "飞书", en: "Lark" },
    enabled: true,
    signUp: "link",
    trustedTenants: [],
    available: true,
    needsConfig: false,
    callbackUrl: "https://capybara.example.com/api/v1/auth/sso/lark/callback",
  },
  {
    plugin: "google",
    label: { zh: "Google", en: "Google" },
    enabled: false,
    signUp: "link",
    trustedTenants: [],
    available: true,
    needsConfig: true,
    callbackUrl: "https://capybara.example.com/api/v1/auth/sso/google/callback",
  },
];

/** A catalog item of the Plugins list (the org usability mockup's super admin captures). */
const plugin = (
  id: string,
  name: string,
  displayName: string,
  over: Partial<CatalogItem> = {},
): CatalogItem =>
  ({
    id,
    name,
    publisher: "Capybara",
    displayName: { zh: displayName, en: displayName },
    description: "",
    scope: "optional",
    scopeOrgs: [],
    builtin: false,
    disabled: false,
    shownToOthers: true,
    enabledOrgs: 1,
    pending: false,
    latestVersion: "1.2.0",
    versions: ["1.2.0"],
    installs: 1,
    source: "marketplace",
    marketplaceId: "official",
    latestMarketplaceVersion: "1.2.0",
    newerInMarketplace: false,
    contentChanged: false,
    componentCounts: { extension: 1, skills: 0, connectorTemplates: 0, agentTemplates: 0 },
    sourceFormat: "capybara",
    updatedAt: RECENT,
    ...over,
  }) as unknown as CatalogItem;

const MODEL_ITEM = "item-polaris";
const PLUGINS: CatalogItem[] = [
  plugin("item-skills", "skills-core", "基础技能", {
    builtin: true,
    scope: "all",
    componentCounts: {
      extension: 0,
      skills: 6,
      connectorTemplates: 0,
      agentTemplates: 0,
      themes: 0,
    },
  }),
  plugin(MODEL_ITEM, "polaris-models", "北辰模型"),
  plugin("item-notes", "workspace-notes", "工作区笔记", { enabledOrgs: 0 }),
  plugin("item-archive", "archive-store", "归档存储"),
];

/** A deployment extension (the extension page's subject). */
const extension = (name: string, label: string, over: Partial<AdminExtension>): AdminExtension =>
  ({
    name,
    displayName: { zh: label, en: label },
    icon: null,
    version: "1.2.0",
    source: "install",
    installSource: "catalog",
    required: false,
    canonicalItemId: null,
    sourceItemIds: [],
    provides: ["model-provider@2"],
    sha256: "a".repeat(64),
    status: "enabled",
    desired: { version: "1.2.0", sha256: "a".repeat(64), state: "enabled" },
    serving: "serving",
    replicas: [
      {
        replicaId: "api-1",
        version: "1.2.0",
        state: "loaded",
        reason: null,
        detail: null,
        heartbeatAt: RECENT,
      },
      {
        replicaId: "api-2",
        version: "1.2.0",
        state: "loaded",
        reason: null,
        detail: null,
        heartbeatAt: RECENT,
      },
    ],
    permissions: [
      {
        category: "provides",
        sensitive: false,
        items: over.provides ?? ["model-provider@2"],
        entries: (over.provides ?? ["model-provider@2"]).map((value) => ({
          value,
          sensitive: false,
        })),
      },
      {
        category: "network",
        sensitive: false,
        items: ["models.example.com"],
        entries: [{ value: "models.example.com", sensitive: false }],
      },
    ],
    added: [],
    addedItems: [],
    removed: [],
    reviewHash: "0123456789abcdef",
    sensitive: false,
    warnings: [],
    configurable: true,
    configValid: true,
    removable: true,
    uiDropped: [],
    client: null,
    clientReports: [],
    ...over,
  }) as AdminExtension;

const MODEL_EXT = "polaris-models";
const DIRECTORY_EXT = "directory-login";
const EXTENSIONS: AdminExtension[] = [
  extension(MODEL_EXT, "北辰模型", { canonicalItemId: MODEL_ITEM, sourceItemIds: [MODEL_ITEM] }),
  extension("archive-store", "归档存储", {
    provides: ["object-store@1"],
    canonicalItemId: "item-archive",
    sourceItemIds: ["item-archive"],
    status: "failed",
    replicas: [
      {
        replicaId: "api-1",
        version: "1.2.0",
        state: "failed",
        reason: "setup_failed",
        detail: "bucket not found",
        heartbeatAt: RECENT,
      },
    ],
  }),
  extension(DIRECTORY_EXT, "目录登录", {
    source: "config",
    installSource: null,
    removable: false,
    provides: ["identity-source@1"],
    permissions: [
      {
        category: "provides",
        sensitive: false,
        items: ["identity-source@1"],
        entries: [{ value: "identity-source@1", sensitive: false }],
      },
    ],
  }),
  // a channel, a login and a directory in one extension, no plugin of its own (spec §1)
  slackExtension(extension(SLACK, "Slack", {})),
];

const config = (plugin: string): DeploymentConfigView => ({
  plugin,
  version: "1.2.0",
  configurable: true,
  schema: {
    type: "object",
    properties: { baseUrl: { type: "string", title: "服务地址", format: "uri" } },
  },
  fields: [
    {
      path: "baseUrl",
      secret: false,
      hot: true,
      source: "db",
      readonly: false,
      value: "https://models.example.com",
      level: "platform",
    },
  ],
  valid: true,
  validated: true,
  issues: [],
});

/**
 * The model plugin package: its marketplace has a newer version (the package page's 更新到 and the
 * extension page's newer-version line).
 * english-comments-ok: quotes the zh UI label.
 */
const MODEL_DETAIL = {
  item: {
    ...PLUGINS[1],
    latestMarketplaceVersion: "1.3.0",
    newerInMarketplace: true,
    packageName: "@capybara-hq/plugin-polaris-models",
    deletedAt: null,
  },
  versions: [
    {
      version: "1.2.0",
      source: "marketplace",
      sourceRef: "official",
      integrity: null,
      contentDigest: null,
      sourceDetail: null,
      manifest: {
        name: "polaris-models",
        version: "1.2.0",
        publisher: "Capybara",
        description: "",
        extension: {
          entry: "dist/index.js",
          manifest: {
            name: MODEL_EXT,
            version: "1.2.0",
            sdk: "^0.1.0",
            provides: ["model-provider@2"],
            requires: [],
            optional: [],
            permissions: { network: ["models.example.com"] },
          },
        },
      },
      size: 2048,
      extensionSha256: "a".repeat(64),
      importedAt: T,
    },
  ],
  hasIcon: false,
} as unknown as CatalogItemDetail;

/** The platform audit page's address: the actor filter set. */
const AUDIT_FILTERED = pagedUrlOf({ actor: "a1" }, PLATFORM_AUDIT_BLANK);
/** The orgs page's address: the first page, no search. */
const ORGS_PAGE = pagedUrlOf({}, ADMIN_ORG_BLANK);

const decision = (status: PermissionStatus, wouldServe: boolean) => ({
  status,
  wouldServe,
  missingPurposes: status === "missing_purposes" ? ["permissions.tools:summarize"] : [],
});

const revision = { version: "1.2.0", sha512: "a".repeat(128) };
const inventoryBase = {
  revision,
  catalogItemId: null,
  source: "npm",
  required: false,
  approved: null,
  candidate: null,
  grant: null,
  placements: [],
};
const PERMISSION_INVENTORY: PermissionInventory = {
  missingRequired: [],
  entries: [
    {
      ...inventoryBase,
      plugin: "team-reports",
      status: "missing_purposes",
      decision: decision("missing_purposes", false),
    },
    {
      ...inventoryBase,
      plugin: "calendar-sync",
      status: "granted",
      decision: decision("granted", true),
      placements: [
        {
          replicaId: "gateway-1",
          version: "1.1.0",
          host: "not_configured",
          placement: "unavailable",
          uncovered: { server: ["host.no-isolation"] },
          hostReasonRetired: true,
        },
      ],
    },
    {
      ...inventoryBase,
      plugin: "ticket-triage",
      status: "partially_revoked",
      decision: decision("partially_revoked", true),
      grant: {
        withdrawn: ["permissions.tools:publish_ticket"],
        serving: ["permissions.tools:read_ticket"],
      },
    },
    {
      ...inventoryBase,
      plugin: "activity-digest",
      status: "granted",
      decision: decision("granted", true),
      candidate: { ...revision, version: "1.3.0" },
    },
  ],
};

/**
 * The model extension's grant (the package page's 权限 tab and the extension page's 运行方式): its
 * version approved, isolated on both replicas. Only the model pages see it, so the inventory page
 * keeps its own rows.
 * english-comments-ok: quotes the zh UI labels.
 */
const MODEL_INVENTORY_ENTRY = {
  ...inventoryBase,
  plugin: MODEL_EXT,
  catalogItemId: MODEL_ITEM,
  source: "catalog",
  status: "granted",
  decision: decision("granted", true),
  placements: ["api-1", "api-2"].map((replicaId) => ({
    replicaId,
    version: "1.2.0",
    host: "available",
    placement: "isolated",
    uncovered: {},
    hostReasonRetired: false,
  })),
} as PermissionInventory["entries"][number];

/** The pages that show the model package's grant. */
const MODEL_PAGES: readonly SuperAdminPage[] = ["plugin", "plugin-permissions", "extension"];

const CAPABILITY_PAGES: readonly SuperAdminPage[] = [
  "extensions-list",
  "marketplace",
  "marketplace-sources",
  "capability-models",
  "capability-model-detail",
  "capability-web-tools",
  "capability-directory",
  "capability-channels",
  "capability-login",
  "push",
  "storage",
];

/** The canonical platform views share actual query data and run their production templates. */
function seedCapabilityPages(qc: QueryClient, page: SuperAdminPage) {
  const provider = (point: PlatformCapabilityPoint, extension: string, enabled = true) =>
    qc.setQueryData(platformCapabilityQuery(point).queryKey, {
      providers: [{ point, extension, enabled, effective: enabled }],
    });
  provider("model-provider", MODEL_EXT);
  provider("directory", SLACK, false);
  provider("channel", SLACK);
  provider("web-search", "jina");
  provider("push-provider", "push-apns", false);
  qc.setQueryData(platformPointDefaultsQuery().queryKey, {
    points: [
      { point: "web-search", candidates: ["jina"], default: "legacy-search", effective: "jina" },
    ],
  });
  qc.setQueryData(platformStorageQuery().queryKey, {
    extension: "blob-store",
    configurationHref: "/admin/plugins/extensions/blob-store",
  });
  qc.setQueryData(adminExtensionsQuery().queryKey, {
    extensions: [
      ...EXTENSIONS,
      extension("blob-store", "对象存储", { provides: ["object-store@1"] }),
      extension("push-apns", "Apple 推送", { provides: ["push-provider@1"] }),
      extension("jina", "Jina 网页工具", { provides: ["web-search@1", "web-fetch@1"] }),
      extension("bedrock", "Amazon Bedrock", {
        status: "pending_config",
        provides: ["model-provider@2"],
      }),
    ],
    drainSeconds: 30,
  });
  qc.setQueryData(adminPurposesQuery().queryKey, { purposes: [] });
  qc.setQueryData<AdminModels>(adminModelsQuery().queryKey, {
    currency: "USD",
    providers: [
      {
        plugin: MODEL_EXT,
        provider: MODEL_EXT,
        status: "ok",
        models: [
          {
            id: "polaris-3",
            displayName: "Polaris 3",
            contextWindow: 128_000,
            parameters: [],
            capabilities: { tools: true, vision: true, reasoning: true },
          },
          {
            id: "polaris-mini",
            displayName: "Polaris Mini",
            contextWindow: 32_000,
            parameters: [],
            disabled: true,
            capabilities: { tools: true, vision: false, reasoning: false },
          },
        ],
      },
    ],
    prices: [
      {
        provider: MODEL_EXT,
        model: "polaris-3",
        inputPerMTok: 2,
        outputPerMTok: 8,
        cacheReadPerMTok: null,
        cacheWritePerMTok: null,
      },
    ],
  });
  const source: Marketplace = {
    id: "official",
    name: "Capybara",
    url: "https://market.example.com/index.json",
    form: "http",
    ref: null,
    lastCommit: null,
    mirrors: [],
    builtin: true,
    enabled: true,
    disabledByConfig: false,
    hasToken: false,
    username: null,
    managed: null,
    lastRefreshedAt: RECENT,
    lastStatus: "ok",
    lastError: null,
    entryCount: 2,
  };
  qc.setQueryData(marketplacesQuery().queryKey, { items: [source], offline: false });
  const first: MarketplaceEntry = {
    sourceId: "official",
    sourceName: source.name,
    name: MODEL_EXT,
    version: "1.2.0",
    summary: {
      en: "Models for general purpose and reasoning tasks.",
      zh: "为通用任务与推理任务提供模型。",
    },
    displayName: { en: "Polaris Models", zh: "北辰模型" },
    minKernel: null,
    homepage: null,
    permissions: { keys: ["provides:model-provider@2"], sensitive: [] },
    source: { npm: { package: "@example/polaris-models", version: "1.2.0", integrity: "fixture" } },
    compatible: true,
    importable: true,
    adopted: { itemId: MODEL_ITEM, versions: ["1.2.0"] },
    newerAvailable: false,
    contentChanged: false,
    icon: PLUGIN_ICON_FIXTURE,
  };
  qc.setQueryData(marketplaceEntriesQuery("", "").queryKey, {
    items:
      page === "marketplace"
        ? [
            first,
            {
              ...first,
              name: "jina",
              displayName: { en: "Jina Web", zh: "Jina 网页工具" },
              summary: { en: "Search and read web pages.", zh: "搜索和读取网页。" },
              permissions: {
                keys: ["provides:web-search@1", "provides:web-fetch@1"],
                sensitive: [],
              },
              adopted: null,
              icon: null,
            },
          ]
        : [],
  });
}

function seededSuper(page: SuperAdminPage): QueryClient {
  const qc = seeded();
  qc.setQueryData(meQuery().queryKey, SUPER_ME);
  qc.setQueryData(adminComponentsQuery("agent_template").queryKey, { components: TEMPLATES });
  qc.setQueryData(adminComponentsQuery("theme").queryKey, { components: [] });
  qc.setQueryData(componentVersionsQuery("agent_template", TEMPLATE_ID).queryKey, {
    versions: VERSIONS,
  });
  qc.setQueryData(adminOrgsQuery().queryKey, { orgs: ORGS });
  qc.setQueryData(adminAgentQuery(AGENT_ID).queryKey, AGENT);
  qc.setQueryData(deploymentSettingsQuery().queryKey, SETTINGS);
  // the platform audit log under one filter (the actor), so the filter row shows its Clear filters button too
  qc.setQueryData(platformAuditQuery(pagedArgsOf(AUDIT_FILTERED)).queryKey, AUDIT);
  qc.setQueryData(adminOrgsPageQuery(pagedArgsOf(ORGS_PAGE)).queryKey, {
    ...firstPage(ORGS),
    limitDefaults: {
      runConcurrency: 4,
      sandbox: { cpu: 2, memoryMb: 4096 },
      subagents: {
        maxDepth: 2,
        maxConcurrentPerConversation: 4,
        maxDispatchesPerRun: 0,
        maxTokensPerRun: 0,
      },
    },
  });
  qc.setQueryData(platformAuditActorsQuery("").queryKey, {
    accounts: [{ id: "a1", name: "Grant", email: "grant@example.com", avatarUrl: null }],
    tokens: [],
    truncated: false,
  });
  qc.setQueryData(loginSourcesQuery().queryKey, { items: LOGIN_SOURCES });
  // the Plugins surface: the installed plugins, the deployment's extensions, one plugin's detail
  qc.setQueryData(catalogItemsQuery().queryKey, { items: PLUGINS, nextOffset: null });
  qc.setQueryData(pendingPluginsQuery().queryKey, { items: [], nextOffset: null });
  const inventoryEntry =
    page === "browser-kills"
      ? {
          ...MODEL_INVENTORY_ENTRY,
          revision: { version: "1.2.0", sha512: browserKillSummary.sha512 },
          grant: { withdrawn: [], serving: ["execution.full-access:browser"] },
        }
      : MODEL_PAGES.includes(page)
        ? MODEL_INVENTORY_ENTRY
        : page === "deployment-extension"
          ? {
              ...inventoryBase,
              plugin: DIRECTORY_EXT,
              source: "config",
              status: "granted" as const,
              decision: decision("granted", true),
              grant: { serving: ["provides:identity-source@1"], withdrawn: [] },
            }
          : undefined;
  qc.setQueryData(
    permissionInventoryQuery().queryKey,
    inventoryEntry === undefined
      ? PERMISSION_INVENTORY
      : { ...PERMISSION_INVENTORY, entries: [...PERMISSION_INVENTORY.entries, inventoryEntry] },
  );
  qc.setQueryData(deploymentRequestsQuery().queryKey, { requests: [] });
  qc.setQueryData(marketplacesQuery().queryKey, { offline: false, items: [] });
  const toolDefaults = {
    list_models: "allow",
    inspect_model: "ask",
    refresh_models: "ask",
  } as const;
  const permissionTools = Object.keys(toolDefaults);
  const modelDetail: CatalogItemDetail =
    page === "plugin-permissions"
      ? {
          ...MODEL_DETAIL,
          item: {
            ...MODEL_DETAIL.item,
            displayName: { en: "Polaris", zh: "北辰模型" },
            newerInMarketplace: false,
          },
          versions: MODEL_DETAIL.versions.map((release) => {
            const ext = release.manifest.extension;
            if (!ext) return release;
            return {
              ...release,
              manifest: {
                ...release.manifest,
                extension: {
                  ...ext,
                  manifest: {
                    ...ext.manifest,
                    permissions: {
                      ...ext.manifest.permissions,
                      tools: permissionTools,
                      silentTools: permissionTools,
                    },
                  },
                },
              },
            };
          }),
        }
      : MODEL_DETAIL;
  qc.setQueryData(catalogItemQuery(MODEL_ITEM).queryKey, modelDetail);
  // The package page reads the extension's serving revision and its confirmed grants.
  const modelExtension = EXTENSIONS[0];
  const modelWithGrants =
    page === "plugin-permissions" && modelExtension
      ? {
          ...modelExtension,
          displayName: modelDetail.item.displayName,
          toolDefaults,
          permissions: [
            ...modelExtension.permissions,
            {
              category: "silentTools",
              sensitive: true,
              items: permissionTools,
              entries: permissionTools.map((value) => ({
                value,
                sensitive: true,
                reason: "silent_tool" as const,
                granted: value !== "refresh_models",
              })),
            },
          ],
        }
      : modelExtension;
  qc.setQueryData(adminExtensionsQuery().queryKey, {
    extensions: EXTENSIONS.map((extension) =>
      extension === modelExtension ? (modelWithGrants ?? extension) : extension,
    ),
    drainSeconds: 30,
  });
  qc.setQueryData(adminExtensionQuery(MODEL_EXT).queryKey, modelWithGrants);
  qc.setQueryData(adminComponentsQuery("skill").queryKey, { components: [] });
  qc.setQueryData(adminComponentsQuery("connector_template").queryKey, { components: [] });
  for (const name of [MODEL_EXT, DIRECTORY_EXT, SLACK]) {
    qc.setQueryData(browserKillsQuery(name).queryKey, {
      kills: page === "browser-kills" && name === MODEL_EXT ? [browserKillSummary] : [],
    });
    qc.setQueryData(
      extensionConfigQuery(name).queryKey,
      name === SLACK ? SLACK_CONFIG : config(name),
    );
    qc.setQueryData(extensionOrgOverridesQuery(name).queryKey, { overrides: [] });
    qc.setQueryData(adminExtensionOrgCountsQuery([name]).queryKey, {
      counts: [{ name, enabledOrgs: 1 }],
    });
    for (const locale of ["zh", "en"] as const)
      qc.setQueryData(deploymentGuidesQuery(name, locale).queryKey, []);
  }
  qc.setQueryData(browserKillQuery(MODEL_EXT, browserKillReport.id).queryKey, browserKillReport);
  qc.setQueryData(channelSummaryQuery(SLACK).queryKey, SLACK_CHANNEL_SUMMARY);
  qc.setQueryData(platformDirectoryOrgsQuery(SLACK).queryKey, SLACK_DIRECTORY_ORGS);
  if (CAPABILITY_PAGES.includes(page)) seedCapabilityPages(qc, page);
  return qc;
}

/** The app route each catalog page stands for (its navigation level, levels.ts). */
const ROUTE: Record<SuperAdminPage, string> = {
  "agent-templates": "/admin/agents/templates",
  "agent-template": "/admin/agents/templates/tpl1",
  agent: `/admin/agents/${AGENT_ID}`,
  settings: "/admin/settings",
  plugins: "/admin/plugins",
  "permission-inventory": "/admin/plugins/inventory",
  "permission-pending": "/admin/plugins/pending",
  plugin: `/admin/plugins/${MODEL_ITEM}`,
  "plugin-permissions": `/admin/plugins/${MODEL_ITEM}`,
  extension: `/admin/plugins/extensions/${MODEL_EXT}`,
  "browser-kills": `/admin/plugins/extensions/${MODEL_EXT}`,
  "deployment-extension": `/admin/plugins/extensions/${DIRECTORY_EXT}`,
  "slack-extension": `/admin/plugins/extensions/${SLACK}`,
  "slack-login-sheet": "/admin/settings",
  audit: "/admin/audit",
  orgs: "/admin/orgs",
  "extensions-list": "/admin/plugins/extensions",
  marketplace: "/admin/marketplace",
  "marketplace-sources": "/admin/marketplace/sources",
  "capability-models": "/admin/capabilities/models",
  "capability-model-detail": `/admin/capabilities/models/${MODEL_EXT}`,
  "capability-web-tools": "/admin/capabilities/web-tools",
  "capability-directory": "/admin/capabilities/directory",
  "capability-channels": "/admin/capabilities/channels",
  "capability-login": "/admin/capabilities/login-methods",
  push: "/admin/push",
  storage: "/admin/storage",
};

function Page({ page }: { page: SuperAdminPage }) {
  switch (page) {
    case "agent-templates":
      return <AdminAgentTemplatesView />;
    case "agent-template":
      return <AdminAgentTemplateView id={TEMPLATE_ID} />;
    case "agent":
      return <AdminAgentView id={AGENT_ID} />;
    case "settings":
      return <AdminSettingsView />;
    case "plugins":
      return <AdminPluginsView />;
    case "permission-inventory":
      return <PermissionInventoryView />;
    case "permission-pending":
      return <PendingView />;
    case "plugin":
      return <PluginDetailView itemId={MODEL_ITEM} />;
    case "plugin-permissions":
      return <PluginDetailView itemId={MODEL_ITEM} tab="permissions" />;
    case "browser-kills":
    case "extension":
      // the plugin's extension is configured on its own page (the plugin page has no extension tab)
      return <AdminDeploymentExtensionView name={MODEL_EXT} />;
    case "deployment-extension":
      return <AdminDeploymentExtensionView name={DIRECTORY_EXT} />;
    case "slack-extension":
      return <AdminDeploymentExtensionView name={SLACK} />;
    case "slack-login-sheet":
      // 部署设置 with Slack's 登录 Sheet open over it, as a click on 登录方式 opens it (english-comments-ok: zh UI label)
      return (
        <>
          <AdminSettingsView />
          <LoginMethodSheet plugin={SLACK} onClose={() => {}} />
        </>
      );
    case "audit":
      return <AdminAuditView initial={AUDIT_FILTERED} />;
    case "orgs":
      return <AdminOrgsView initial={ORGS_PAGE} />;
    case "extensions-list":
      return <PlatformExtensions />;
    case "marketplace":
      return <MarketplaceView sourceId="" q="" />;
    case "marketplace-sources":
      return <SourcesView />;
    case "capability-models":
      return <AdminModelsView />;
    case "capability-model-detail":
      return <AdminModelProviderView plugin={MODEL_EXT} />;
    case "capability-web-tools":
      return <PlatformWebToolsView initial="search" />;
    case "capability-channels":
      return <PlatformProvidersView section="channels" />;
    case "capability-directory":
      return <PlatformProvidersView section="directory" />;
    case "capability-login":
      return <PlatformLoginMethodsView />;
    case "push":
      return <PushView />;
    case "storage":
      return <PlatformStorageView />;
  }
}

/** A super admin page in the admin console's shell. */
export function SuperAdminPageCatalog({ page }: { page: SuperAdminPage }) {
  const [client] = useState(() => seededSuper(page));
  const adminGroups = useAdminGroups();
  const { onOpenCommands: _, ...sidebar } = sidebarProps(
    {
      active:
        page === "settings" || page === "slack-login-sheet"
          ? "settings"
          : page === "agent-templates" || page === "agent-template" || page === "agent"
            ? "agents"
            : page === "audit" || page === "orgs"
              ? page
              : "plugins",
      context: "admin",
      level: "superAdmin",
    },
    (id) => NAV.find((p) => p.id === id)?.href ?? "#",
  );
  const catalogSidebar =
    (page === "browser-kills" || page === "plugin-permissions") && sidebar.context.kind === "admin"
      ? { ...sidebar, context: { ...sidebar.context, groups: adminGroups } }
      : sidebar;
  return (
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={SESSION}>
        <AppShell sidebar={catalogSidebar} commands={COMMANDS}>
          {/* the page's real route's navigation level, as the app frame sets it */}
          <PageLevelContext.Provider value={pathLevel(ROUTE[page])}>
            <Page page={page} />
          </PageLevelContext.Provider>
        </AppShell>
      </SessionContext.Provider>
    </QueryClientProvider>
  );
}
