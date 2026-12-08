"use client";

import { AppShell, PageLevelContext } from "@capybara-hq/design";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLocale } from "next-intl";
import { useState } from "react";
import ContextView from "../../app/(app)/capabilities/context/view";
import FilePreviewsView from "../../app/(app)/capabilities/file-previews/view";
import OrgCapabilitiesModelsView from "../../app/(app)/capabilities/models/view";
import TriggerSourcesView from "../../app/(app)/capabilities/trigger-sources/view";
import WebToolsView from "../../app/(app)/capabilities/web-tools/view";
import EvalSetView from "../../app/(app)/evals/[setId]/view";
import EvalRunView from "../../app/(app)/evals/runs/[runId]/view";
import EvalSetsView from "../../app/(app)/evals/view";
import MarketplaceView from "../../app/(app)/marketplace/view";
import PluginItemView from "../../app/(app)/plugins/[itemId]/view";
import DeploymentExtensionView from "../../app/(app)/plugins/extensions/[name]/view";
import OrgExtensionsView from "../../app/(app)/plugins/extensions/view";
import PluginsView from "../../app/(app)/plugins/view";
import AppearanceSettingsView from "../../app/(app)/settings/appearance/view";
import AuditView from "../../app/(app)/settings/audit/view";
import AutomationSettingsView from "../../app/(app)/settings/automations/view";
import MembersView from "../../app/(app)/settings/members/view";
import OrgModelsView from "../../app/(app)/settings/models/view";
import SecuritySettingsView from "../../app/(app)/settings/security/view";
import TokensView from "../../app/(app)/settings/tokens/view";
import TrajectoriesView from "../../app/(app)/trajectories/view";
import { pathLevel } from "../../components/shell/levels";
import { useNav } from "../../components/shell/nav";
import { type Session, SessionContext } from "../../components/shell/session";
import type { AuditEvent, AuditPage } from "../../lib/admin";
import { AUDIT_BLANK } from "../../lib/audit-filters";
import type { OrgCatalogDetail } from "../../lib/catalog";
import type { ChannelConnection } from "../../lib/channels";
import {
  EVAL_RUNS_PREFIX,
  type EvalResultRow,
  type EvalRun,
  type EvalSet,
  type EvalSetDetail,
} from "../../lib/evals";
import type { OrgExtension } from "../../lib/extensions";
import { INVITES_PREFIX, type Invitation, MEMBER_BLANK, type Member } from "../../lib/members";
import type { OrgSecurityView } from "../../lib/org-security";
import type { ServiceToken } from "../../lib/orgs";
import {
  NO_FILTERS,
  type PagedArgs,
  type PagedFilters,
  pagedArgsOf,
  pagedUrlOf,
} from "../../lib/paged-url";
import { agentQuery } from "../../lib/query/agents";
import { authSourcesQuery } from "../../lib/query/auth";
import { automationsPageQuery } from "../../lib/query/automations";
import {
  orgContextProvidersQuery,
  orgTriggerSourceSettingsQuery,
} from "../../lib/query/capability-org";
import {
  orgCatalogItemQuery,
  orgCatalogQuery,
  orgMarketplaceEntriesQuery,
} from "../../lib/query/catalog";
import {
  channelsQuery,
  orgExtensionOverridesQuery,
  orgExtensionsQuery,
} from "../../lib/query/channels";
import { orgComponentsQuery } from "../../lib/query/components";
import { allModelsQuery } from "../../lib/query/conversation";
import { directoryStateQuery } from "../../lib/query/directory";
import {
  type EvalRunState,
  evalResultsQuery,
  evalRunQuery,
  evalRunsQuery,
  evalSetQuery,
  evalSetsQuery,
} from "../../lib/query/evals";
import { membersPageQuery, membersQuery } from "../../lib/query/members";
import {
  extensionPointDefaultsQuery,
  invitationsQuery,
  modelsCatalogQuery,
  orgAuditActorsQuery,
  orgAuditQuery,
  orgPurposesQuery,
  orgSecurityQuery,
  pluginInstallsQuery,
  serviceTokensQuery,
} from "../../lib/query/settings";
import { meQuery } from "../../lib/query/shell";
import { trajectoriesQuery } from "../../lib/query/trajectories";
import type { Me } from "../../lib/session";
import { TRAJECTORY_BLANK, type TrajectoryListItem } from "../../lib/trajectories";
import { COMMANDS, firstPage } from "./fixtures";
import { AGENTS, AUTOMATIONS, ME, ORG, PLUGIN_CATALOG, RECENT, seeded, T } from "./member-pages";
import type { AdminPage } from "./routes";
import { sidebarProps } from "./shell-fixture";
import { SLACK, SLACK_ORG_OVERRIDES, SLACK_ORG_SYNC, SLACK_PROVIDES } from "./slack-extension";

/**
 * `/dev/ui/pages/org-<page>`: the org admin pages phase 2 changed (settings members, tokens,
 * automations and audit, plugins, trajectories, evals with a set and a run) drawn from a seeded
 * query cache at an admin's role, for the responsive matrix (`visual/responsive.spec.ts`). They
 * are desktop-only on touch, so the matrix draws them with a fine pointer at every width.
 */

const ADMIN_ME: Me = {
  ...ME,
  memberships: [{ orgId: ORG, slug: "acme", name: "Acme", role: "admin" }],
};

const SESSION: Session = { me: ADMIN_ME, reload: async () => {}, switchOrg: async () => {} };

const PEOPLE: [string, string, string, Member["role"]][] = [
  ["a1", "Grant", "grant@example.com", "admin"],
  ["a2", "林晓", "lin@example.com", "owner"],
  ["a3", "Marta Ruiz", "marta@example.com", "member"],
  ["a4", "陈默", "chen@example.com", "guest"],
];

const MEMBERS: Member[] = PEOPLE.map(([id, displayName, email, role]) => ({
  account: { id, displayName, email, avatarUrl: null },
  role,
  joinedAt: T,
  anonymous: false,
}));

const INVITATIONS: Invitation[] = [
  ["i1", "member", "pending"],
  ["i2", "guest", "expired"],
].map(([id, role, status]) => ({
  id: id as string,
  orgId: ORG,
  role: role as Invitation["role"],
  createdBy: "a1",
  createdAt: T,
  expiresAt: "2026-11-30T08:30:00.000Z",
  acceptedAt: null,
  revokedAt: null,
  status: status as Invitation["status"],
}));

const TOKENS: ServiceToken[] = [
  ["t1", "CI deploy", "member", null, RECENT],
  ["t2", "Reporting 导出", "guest", "2026-12-31T00:00:00.000Z", null],
  ["t3", "Old integration", "member", "2026-10-01T00:00:00.000Z", T],
].map(([id, name, role, expiresAt, lastUsedAt]) => ({
  id: id as string,
  name: name as string,
  role: role as ServiceToken["role"],
  createdAt: T,
  lastUsedAt: lastUsedAt as string | null,
  expiresAt: expiresAt as string | null,
}));

/**
 * The org log's events: real kernel action names (so each shows its label), the target's id and
 * the name the kernel resolves for it (null: a target the log cannot name), one deleted.
 */
const AUDIT_EVENTS: [action: string, target: string | null, label: string | null][] = [
  ["org.member.role_changed", "acc_7f3a9c", "Mia Chen"],
  ["org.service_token.created", "tok_51be02", "ci-deploy"],
  ["agent.updated", "agt_2c91d4", "Support triage"],
  ["org.invitation.created", "inv_0d77e1", null],
  ["trajectory.viewed", "conv_93a0c5", null],
  ["connector.deleted", "con_4e18b6", "Jira Cloud"],
  ["plugin.org_installed", "pin_6a2f30", "GitHub"],
  ["org.settings_updated", "org_acme", "Acme"],
];

/** The audit log's first page (also the platform audit page's, `super-admin-pages.tsx`). */
export const AUDIT: AuditPage = {
  items: AUDIT_EVENTS.map(
    ([action, target, targetLabel], i): AuditEvent => ({
      id: String(100 - i),
      at: new Date(Date.parse(RECENT) - i * 3_600_000).toISOString(),
      actor:
        i === 6 ? null : { id: "a1", name: "Grant", email: "grant@example.com", avatarUrl: null },
      viaToken: i === 1,
      viaAgent: i === 2,
      action,
      target,
      targetLabel,
      targetDeleted: action === "connector.deleted",
    }),
  ),
  page: 1,
  size: 20,
  total: AUDIT_EVENTS.length,
  totalCapped: false,
  asOf: "100",
  newer: 0,
};

const EXTENSIONS: OrgExtension[] = [
  ["search-web", "1.2.0", true, ["web-search@1"], false],
  ["lark", "0.9.3", true, ["channel@1"], true],
  ["model-fake", "0.1.0", false, ["model-provider@2"], false],
  ["memory", "0.4.1", true, ["agent-memory@1"], false],
].map(([plugin, version, enabled, provides, needsConfig]) => ({
  plugin: plugin as string,
  version: version as string,
  enabled: enabled as boolean,
  // An extension with overridable fields is configurable, and an org that saved no copy follows
  configurable: needsConfig as boolean,
  permissions: [],
  provides: provides as string[],
  needsConfig: needsConfig as boolean,
  available: true,
  switchable: true,
  catalogItem: { itemId: `item-${plugin}`, scope: "optional" },
  pluginUsable: true,
  canonicalItemId: `item-${plugin}`,
  sourceItemIds: [`item-${plugin}`],
  overrideState: needsConfig ? "following" : "none",
})) as OrgExtension[];

/** A deployment extension: declared in the startup configuration, no plugin of its own. */
const DEPLOYMENT_EXTENSION = {
  plugin: "directory-sso",
  displayName: { en: "Directory sign-in", zh: "通讯录登录" },
  version: "1.0.0",
  enabled: true,
  configurable: true,
  permissions: [],
  provides: ["identity-source@1"],
  needsConfig: false,
  available: true,
  required: true,
  switchable: false,
  catalogItem: null,
  pluginUsable: null,
  canonicalItemId: null,
  sourceItemIds: [],
  overrideState: "following",
} as OrgExtension;

/** The org's Lark and Slack connections (their extension pages' 渠道): one failing each. (english-comments-ok: zh UI label) */
const LARK_CHANNELS: ChannelConnection[] = [
  ["ch1", "Support bot", null, "lark"],
  ["ch2", "Sales bot", "app_ticket_invalid", "lark"],
  ["ch3", "Team Slack", null, SLACK],
  ["ch4", "Sales Slack", "invalid_auth", SLACK],
].map(([id, name, lastError, plugin], i) => ({
  id: id as string,
  orgId: ORG,
  plugin: plugin as string,
  name: name as string,
  agentId: AGENTS[i % AGENTS.length]?.id ?? "ag1",
  unboundPolicy: "bind",
  status: "active",
  inboundMode: "long_connection",
  processDisplay: null,
  webhookSupported: false,
  webhookUrl: null,
  lastError: lastError ?? null,
  hasError: lastError !== null,
  botUserId: null,
  tenantId: null,
  config: {},
  secrets: [],
  createdBy: "a1",
  createdAt: T,
  updatedAt: T,
}));

/** Slack in the org: a channel, a login and a directory, no plugin of its own (spec §1). */
const SLACK_ORG_EXTENSION = {
  ...DEPLOYMENT_EXTENSION,
  plugin: SLACK,
  displayName: { en: "Slack", zh: "Slack" },
  version: "1.4.0",
  required: false,
  switchable: true,
  provides: SLACK_PROVIDES,
} as OrgExtension;

/** The plugin the detail pages draw: Lark, whose extension needs the org's configuration. */
const DETAIL_ITEM = "item-lark";

/** The org configuration of an extension (the extension page's form), following the platform. */
const OVERRIDES = {
  state: "following" as const,
  valid: false,
  issues: [],
  fields: [
    { path: "appId", secret: false, platform: { value: "cli_platform" } },
    { path: "appSecret", secret: true, platform: { set: false } },
  ],
};

const RUN_STATUSES = ["completed", "failed", "running", "completed", "aborted"] as const;

const TRAJECTORIES: TrajectoryListItem[] = RUN_STATUSES.map((status, i) => {
  const a = AGENTS[i % AGENTS.length];
  return {
    conversationId: `cv${i + 1}`,
    agentId: a?.id ?? "ag1",
    agentName: a?.definition.name ?? "",
    accountId: "a1",
    title:
      ["Competitor pricing brief", null, "Refund wording", "Interview notes", "Q3 invoice"][i] ??
      null,
    updatedAt: new Date(Date.parse(RECENT) - i * 86_400_000).toISOString(),
    lastRun: { runId: `r${i}`, status, startedAt: RECENT },
  };
});

const SET_ID = "es1";

const EVAL_SETS: EvalSet[] = [
  {
    id: SET_ID,
    agentId: "ag1",
    name: "Brief quality",
    description: "Sampled briefs with citations.",
    rubric: "The brief cites every claim.",
    caseCount: 3,
    createdAt: T,
  },
  {
    id: "es2",
    agentId: "ag2",
    name: "Ledger matching",
    description: "",
    rubric: null,
    caseCount: 0,
    createdAt: T,
  },
];

const EVAL_SET: EvalSetDetail = {
  ...(EVAL_SETS[0] as EvalSet),
  cases: ["Competitor pricing", "Interview notes", "Refund wording"].map((title, i) => ({
    id: `c${i + 1}`,
    sourceConversationId: `cv${i + 1}`,
    sourceRunId: `r${i}`,
    agentVersion: 1,
    title,
    replayableSteps: 3 + i,
    createdAt: T,
  })),
};

const RUN_ID = "er1";

const EVAL_RUN: EvalRun = {
  id: RUN_ID,
  setId: SET_ID,
  mode: "step",
  candidate: { agentVersion: 2 },
  judge: true,
  status: "completed",
  tokenCap: 200_000,
  tokensUsed: 48_200,
  casesTotal: 3,
  casesDone: 3,
  estimate: {
    cases: 3,
    modelRequests: 9,
    judgeRequests: 9,
    estimatedTokens: 60_000,
    estimatedCost: 0.42,
    currency: "USD",
  },
  summary: {
    done: 8,
    errors: 1,
    skipped: 0,
    toolCallsMatchRate: 0.75,
    meanTextSimilarity: 0.81,
    judgePassRate: 0.67,
    judgeErrors: 0,
    humanPassRate: null,
    labeled: 0,
    drifted: 0,
  },
  error: null,
  createdAt: T,
  finishedAt: RECENT,
};

const RESULT_ROWS: EvalResultRow[] = (
  [
    ["done", "pass", true, 0.92],
    ["done", "fail", false, 0.4],
    ["error", null, null, null],
    ["done", "pass", true, 0.88],
  ] as const
).map(([status, verdict, match, sim], i) => ({
  id: `er-${i + 1}`,
  caseId: `c${(i % 3) + 1}`,
  step: i + 1,
  modelCallSeq: i + 3,
  status,
  judgeStatus: verdict === null ? "none" : "done",
  verdict,
  label: null,
  driftCount: 0,
  errorCode: status === "error" ? "eval.model_failed" : null,
  toolCallsMatch: match,
  textSimilarity: sim,
  updatedAt: RECENT,
}));

/** The read of page 1 of a table without filters set. */
const FIRST = <F extends PagedFilters>(blank: F): PagedArgs<F> =>
  pagedArgsOf(pagedUrlOf({}, blank));

const LARK_TOOL_DEFAULTS = { list_messages: "allow", send_message: "ask" } as const;
const SECURITY: OrgSecurityView = {
  revision: "1".repeat(64),
  allowedProfiles: {
    configured: null,
    platform: ["request-approval"],
    effective: ["request-approval"],
    source: "db",
  },
  projectReach: {
    configured: null,
    platform: "paths",
    effective: "paths",
    source: "db",
    limitingLayer: "platform",
  },
  gitPushDenials: [],
  items: Object.entries(LARK_TOOL_DEFAULTS).map(([tool, defaultPolicy]) => ({
    toolKey: `plugin__lark__${tool}`,
    source: "extension",
    defaultPolicy,
    policy: tool === "list_messages" ? "allow" : "ask",
    unattendedPolicy: tool === "list_messages" ? "allow" : "ask",
  })),
  page: 1,
  size: 20,
  total: Object.keys(LARK_TOOL_DEFAULTS).length,
  totalCapped: false,
};

function seededAdmin(page: AdminPage): QueryClient {
  const qc = seeded();
  // the gate reads the session from the cache: an admin, not the member of the member pages
  qc.setQueryData(meQuery().queryKey, ADMIN_ME);
  qc.setQueryData(membersQuery(ORG).queryKey, {
    members: MEMBERS.map(({ account: a, role, anonymous }) => ({
      accountId: a.id,
      displayName: a.displayName,
      email: a.email,
      avatarUrl: a.avatarUrl,
      role,
      anonymous,
    })),
  });
  qc.setQueryData(membersPageQuery(ORG, FIRST(MEMBER_BLANK)).queryKey, firstPage(MEMBERS));
  qc.setQueryData(invitationsQuery(ORG, FIRST(NO_FILTERS)).queryKey, firstPage(INVITATIONS));
  qc.setQueryData(serviceTokensQuery(ORG).queryKey, { tokens: TOKENS });
  if (page === "tokens") {
    qc.setQueryData(authSourcesQuery().queryKey, [
      { plugin: "example-sso", label: { en: "Example SSO", zh: "示例单点登录" } },
    ]);
  }
  qc.setQueryData(orgAuditQuery(ORG, pagedArgsOf(pagedUrlOf({}, AUDIT_BLANK))).queryKey, AUDIT);
  qc.setQueryData(orgAuditActorsQuery(ORG).queryKey, {
    accounts: [{ id: "a1", name: "Grant", email: "grant@example.com", avatarUrl: null }],
    tokens: [],
    truncated: false,
  });
  qc.setQueryData(
    automationsPageQuery(ORG, "all", FIRST(NO_FILTERS)).queryKey,
    firstPage(AUTOMATIONS),
  );
  qc.setQueryData(orgExtensionsQuery(ORG).queryKey, {
    extensions: [
      ...EXTENSIONS.map((extension) => {
        if (page === "capability-models" && extension.plugin === "model-fake") {
          return { ...extension, enabled: true };
        }
        if (page !== "plugin-permissions" || extension.plugin !== "lark") return extension;
        const items = Object.keys(LARK_TOOL_DEFAULTS);
        return {
          ...extension,
          toolDefaults: LARK_TOOL_DEFAULTS,
          permissions: [
            {
              category: "tools",
              sensitive: true,
              items,
              entries: items.map((value) => ({ value, sensitive: true, reason: "tools" as const })),
            },
          ],
        };
      }),
      DEPLOYMENT_EXTENSION,
      SLACK_ORG_EXTENSION,
    ],
  });
  qc.setQueryData(orgSecurityQuery(ORG, FIRST(NO_FILTERS)).queryKey, SECURITY);
  qc.setQueryData(orgExtensionOverridesQuery(ORG, SLACK).queryKey, SLACK_ORG_OVERRIDES);
  qc.setQueryData(directoryStateQuery(ORG, SLACK).queryKey, {
    state: SLACK_ORG_SYNC,
    availability: "ready",
  });
  const lark = PLUGIN_CATALOG.find((i) => i.id === DETAIL_ITEM);
  if (lark !== undefined) {
    const detail: OrgCatalogDetail = {
      item: {
        ...lark,
        description: "Chat with your agents in Lark groups and direct messages.",
        ...(page === "plugin-permissions" && {
          descriptionZh: "在群聊和私聊中与智能体对话。",
        }),
      },
      hasIcon: false,
      extension: "lark",
      templates: [],
      dependencies: [],
      skills: [],
      agents: [],
    };
    qc.setQueryData(orgCatalogItemQuery(ORG, DETAIL_ITEM).queryKey, detail);
  }
  qc.setQueryData(orgComponentsQuery(ORG, { itemId: DETAIL_ITEM }).queryKey, { components: [] });
  qc.setQueryData(pluginInstallsQuery(ORG).queryKey, { installs: [] });
  qc.setQueryData(orgExtensionOverridesQuery(ORG, "lark").queryKey, OVERRIDES);
  qc.setQueryData(channelsQuery(ORG).queryKey, { channels: LARK_CHANNELS });
  qc.setQueryData(orgExtensionOverridesQuery(ORG, DEPLOYMENT_EXTENSION.plugin).queryKey, {
    ...OVERRIDES,
    valid: true,
  });
  qc.setQueryData(orgCatalogQuery(ORG).queryKey, { items: PLUGIN_CATALOG });
  // Org settings › Models: its section tabs (models / purpose defaults) over an org without providers yet
  qc.setQueryData(orgPurposesQuery(ORG).queryKey, { purposes: [] });
  qc.setQueryData(allModelsQuery(ORG).queryKey, { providers: [] });
  qc.setQueryData(modelsCatalogQuery(ORG).queryKey, {
    providers:
      page === "capability-models"
        ? [
            {
              provider: "model-fake",
              plugin: "model-fake",
              displayName: { en: "Test model service", zh: "测试模型服务" },
              status: "ok",
              models: [],
            },
          ]
        : [],
  });
  qc.setQueryData(extensionPointDefaultsQuery(ORG).queryKey, {
    points: [
      {
        point: "web-search",
        candidates: ["exa", "jina"],
        default: "exa",
        effective: "exa",
        effectiveSource: "org_default",
      },
      {
        point: "web-fetch",
        candidates: ["jina"],
        default: null,
        effective: "jina",
        effectiveSource: "sole_candidate",
      },
    ],
  });
  qc.setQueryData(orgContextProvidersQuery(ORG).queryKey, {
    providers: [
      { point: "context", extension: "workspace-context", enabled: true, effective: false },
    ],
  });
  qc.setQueryData(orgTriggerSourceSettingsQuery(ORG).queryKey, {
    items: [
      {
        source: SLACK,
        name: { zh: "Slack 事件", en: "Slack events" },
        enabled: true,
        platformAllowed: true,
      },
    ],
    off: [],
  });
  if (page === "directory") {
    qc.setQueryData(directoryStateQuery(ORG, DEPLOYMENT_EXTENSION.plugin).queryKey, {
      state: null,
      availability: "unavailable",
    });
  }
  qc.setQueryData(orgMarketplaceEntriesQuery(ORG, "", "").queryKey, { items: [] });
  qc.setQueryData(
    trajectoriesQuery(ORG, FIRST(TRAJECTORY_BLANK)).queryKey,
    firstPage(TRAJECTORIES, { asOf: RECENT, newer: 0 }),
  );
  qc.setQueryData(evalSetsQuery(ORG).queryKey, { sets: EVAL_SETS });
  qc.setQueryData(evalSetQuery(ORG, SET_ID).queryKey, EVAL_SET);
  qc.setQueryData(
    evalRunsQuery(ORG, SET_ID, FIRST(NO_FILTERS)).queryKey,
    firstPage([EVAL_RUN], { asOf: RECENT, newer: 0 }),
  );
  const state: EvalRunState = { run: EVAL_RUN, quiet: 0 };
  qc.setQueryData(evalRunQuery(ORG, RUN_ID).queryKey, state);
  qc.setQueryData(
    evalResultsQuery(ORG, RUN_ID, FIRST(NO_FILTERS)).queryKey,
    firstPage(RESULT_ROWS),
  );
  const agent = AGENTS[0];
  if (agent !== undefined) qc.setQueryData(agentQuery(ORG, agent.id).queryKey, agent);
  return qc;
}

/** The app route each catalog page stands for (its navigation level, levels.ts). */
const ROUTE: Record<AdminPage, string> = {
  members: "/settings/members",
  tokens: "/settings/tokens",
  automations: "/settings/automations",
  audit: "/settings/audit",
  plugins: "/plugins",
  appearance: "/settings/appearance",
  marketplace: "/marketplace",
  extensions: "/plugins/extensions",
  "capability-models": "/capabilities/models",
  "file-previews": "/capabilities/file-previews",
  "web-tools": "/capabilities/web-tools",
  context: "/capabilities/context",
  "trigger-sources": "/capabilities/trigger-sources",
  directory: "/settings/members",
  models: "/capabilities/models",
  plugin: `/plugins/${DETAIL_ITEM}`,
  "plugin-permissions": `/plugins/${DETAIL_ITEM}`,
  security: "/settings/security",
  extension: "/plugins/extensions/lark",
  "deployment-extension": "/plugins/extensions/directory-sso",
  "slack-extension": `/plugins/extensions/${SLACK}`,
  trajectories: "/trajectories",
  evals: "/evals",
  "eval-set": "/evals/s1",
  "eval-run": "/evals/runs/r1",
};

function Page({ page }: { page: AdminPage }) {
  switch (page) {
    case "members":
      return (
        <MembersView
          initial={pagedUrlOf({}, MEMBER_BLANK)}
          invitesInitial={pagedUrlOf({}, NO_FILTERS, INVITES_PREFIX)}
        />
      );
    case "tokens":
      return <TokensView />;
    case "automations":
      return <AutomationSettingsView initial={pagedUrlOf({}, NO_FILTERS)} />;
    case "audit":
      return <AuditView initial={pagedUrlOf({}, AUDIT_BLANK)} />;
    case "plugins":
      return <PluginsView staging={null} />;
    case "appearance":
      return <AppearanceSettingsView />;
    case "models":
      return <OrgModelsView />;
    case "marketplace":
      return <MarketplaceView initial="imported" />;
    case "extensions":
      return <OrgExtensionsView />;
    case "capability-models":
      return <OrgCapabilitiesModelsView capability />;
    case "file-previews":
      return <FilePreviewsView />;
    case "web-tools":
      return <WebToolsView initial="search" />;
    case "context":
      return <ContextView />;
    case "trigger-sources":
      return <TriggerSourcesView />;
    case "directory":
      return (
        <MembersView
          initialTab="directory"
          initial={pagedUrlOf({}, MEMBER_BLANK)}
          invitesInitial={pagedUrlOf({}, NO_FILTERS, INVITES_PREFIX)}
        />
      );
    case "plugin":
      return <PluginItemView itemId={DETAIL_ITEM} />;
    case "plugin-permissions":
      return <PluginItemView itemId={DETAIL_ITEM} tab="permissions" />;
    case "security":
      return <SecuritySettingsView initial={pagedUrlOf({}, NO_FILTERS)} />;
    case "extension":
      // the plugin's extension is configured on its own page (the plugin page has no extension tab)
      return <DeploymentExtensionView name="lark" />;
    case "deployment-extension":
      return <DeploymentExtensionView name={DEPLOYMENT_EXTENSION.plugin} />;
    case "slack-extension":
      return <DeploymentExtensionView name={SLACK} />;
    case "trajectories":
      return <TrajectoriesView initial={pagedUrlOf({}, TRAJECTORY_BLANK)} />;
    case "evals":
      return <EvalSetsView />;
    case "eval-set":
      return (
        <EvalSetView setId={SET_ID} runsInitial={pagedUrlOf({}, NO_FILTERS, EVAL_RUNS_PREFIX)} />
      );
    case "eval-run":
      return <EvalRunView runId={RUN_ID} initial={pagedUrlOf({}, NO_FILTERS)} />;
  }
}

/** An org admin page in the workspace shell. */
export function AdminPageCatalog({ page }: { page: AdminPage }) {
  const [client] = useState(() => seededAdmin(page));
  const zh = useLocale().startsWith("zh");
  const { primary, more, inbox, commands } = useNav();
  const localizeShell = page === "plugin-permissions" || page === "security";
  const capability =
    ROUTE[page].startsWith("/capabilities") || page === "marketplace" || page === "extensions";
  const { onOpenCommands: _, ...sidebar } = sidebarProps(
    { active: capability ? "skills-connectors" : "settings", level: "guest" },
    () => "#",
  );
  return (
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={SESSION}>
        <AppShell
          sidebar={
            localizeShell && sidebar.context.kind === "work"
              ? {
                  ...sidebar,
                  context: {
                    ...sidebar.context,
                    primary,
                    more,
                    inbox,
                    moreExtensions: [],
                    org: sidebar.context.org && {
                      ...sidebar.context.org,
                      name: zh ? "示例组织" : "Example organization",
                      initial: zh ? "示" : "E",
                      role: zh ? "组织管理员" : "Organization admin",
                    },
                  },
                  ...(sidebar.conversations && {
                    conversations: { ...sidebar.conversations, groups: [] },
                  }),
                }
              : sidebar
          }
          commands={localizeShell ? commands : COMMANDS}
        >
          {/* the page's real route's navigation level, as the app frame sets it */}
          <PageLevelContext.Provider value={pathLevel(ROUTE[page])}>
            <Page page={page} />
          </PageLevelContext.Provider>
        </AppShell>
      </SessionContext.Provider>
    </QueryClientProvider>
  );
}
