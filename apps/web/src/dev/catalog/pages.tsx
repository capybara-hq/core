"use client";

import { AppShell } from "@capybara-hq/design";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import ExtensionPermissionConfirmView from "../../app/(app)/admin/plugins/extensions/[name]/permissions/view";
import AdminOverviewView from "../../app/(app)/admin/view";
import AppAuthorizeView from "../../app/(auth)/apps/authorize/view";
import { ADMIN_PAGES } from "../../components/admin-nav";
import type {
  AdminAttention,
  AdminHealth,
  AdminHealthQueue,
  AdminOverview,
  AdminUsageWeek,
  AuditPage,
} from "../../lib/admin";
import type { PlatformInboxView } from "../../lib/admin-inbox";
import type { AdminIsolationStatus } from "../../lib/admin-isolation";
import type { ExtensionPermissionReview } from "../../lib/permission-review";
import {
  adminAttentionQuery,
  adminExtensionQuery,
  adminHealthQuery,
  adminInboxQuery,
  adminIsolationQuery,
  adminOverviewQuery,
  adminUsageQuery,
  extensionPermissionReviewQuery,
  platformAuditFirstPage,
  platformAuditQuery,
} from "../../lib/query/admin";
import { platformMetaQuery } from "../../lib/query/app-auth";
import { authSourcesQuery } from "../../lib/query/auth";
import { maybeMeQuery, meQuery } from "../../lib/query/shell";
import type { Me } from "../../lib/session";
import { COMMANDS } from "./fixtures";
import { PERMISSION_REVIEW_FIXTURE, PermissionReviewCatalog } from "./permission-review";
import { RefHydrating } from "./ref-block";
import type { PageRoute } from "./routes";
import { sidebarProps } from "./shell-fixture";

// Real app pages drawn from a seeded query cache (no kernel), for the screenshot tests of pages
// whose sections each read for themselves (apps/web/visual/admin-overview.spec.ts).

const T = "2026-11-10T08:30:00.000Z";

const ME: Me = {
  account: {
    id: "a1",
    displayName: "Grant",
    email: null,
    isSuperAdmin: true,
    avatarUrl: null,
    avatarSource: null,
  },
  via: "session",
  currentOrgId: "o1",
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "owner" }],
  canCreateOrg: true,
};

const OVERVIEW: AdminOverview = { orgs: 4, accounts: 37, attentionTotal: 11 };

const INBOX: PlatformInboxView = {
  items: [],
  truncated: false,
  total: 6,
  byType: {
    catalog_request: 3,
    permission_confirmation: 1,
    scope_sync_failed: 2,
    extension_disabled: 0,
    ownership_transferred: 0,
    push_auth_failed: 0,
  },
};

const ATTENTION: AdminAttention = {
  extensions: [
    {
      name: "lark",
      displayName: { zh: "飞书", en: "Lark" },
      icon: null,
      status: "pending_config",
      reason: "config",
    },
    {
      name: "sandbox-e2b",
      displayName: null,
      icon: null,
      status: "failed",
      reason: "load_failed",
    },
  ],
  updates: [
    {
      itemId: "11111111-1111-4111-8111-111111111111",
      name: "slack",
      displayName: { zh: "Slack", en: "Slack" },
      icon: null,
      version: "1.2.0",
      marketplaceVersion: "1.3.0",
      marketplaceId: "official",
      marketplaceName: "Capybara Official",
    },
  ],
  providers: [
    {
      plugin: "model-openai-compatible",
      displayName: { zh: "OpenAI 兼容", en: "OpenAI compatible" },
      icon: null,
      problem: "list_failed",
    },
  ],
  outbox: [],
  queue: [],
  more: { extensions: 0, updates: 0, providers: 0, outbox: 0, queue: 0 },
  unavailable: [],
};

const AUDIT: AuditPage = {
  items: [
    {
      id: "12",
      at: T,
      actor: { id: "a1", name: "Grant", email: null, avatarUrl: null },
      viaToken: false,
      viaAgent: false,
      action: "deployment.settings.updated",
      target: null,
      targetLabel: null,
      targetDeleted: false,
    },
    {
      id: "11",
      at: T,
      actor: { id: "a1", name: "Grant", email: null, avatarUrl: null },
      viaToken: false,
      viaAgent: true,
      action: "catalog.scope_changed",
      target: "11111111-1111-4111-8111-111111111111",
      targetLabel: "GitHub",
      targetDeleted: false,
    },
    {
      id: "10",
      at: T,
      actor: null,
      viaToken: false,
      viaAgent: false,
      action: "bootstrap.completed",
      target: null,
      targetLabel: null,
      targetDeleted: false,
    },
    {
      id: "9",
      at: T,
      actor: { id: "a2", name: "Mia", email: "mia@example.com", avatarUrl: null },
      viaToken: true,
      viaAgent: false,
      action: "marketplace.added",
      target: "official",
      targetLabel: "Capybara official",
      targetDeleted: false,
    },
  ],
  page: 1,
  size: 20,
  total: 4,
  totalCapped: false,
  asOf: "12",
  newer: 0,
};

const QUEUE = (name: string, over: Partial<AdminHealthQueue> = {}): AdminHealthQueue => ({
  name,
  waiting: 0,
  active: 0,
  delayed: 0,
  failed: 0,
  failedLastDay: 0,
  ...over,
});

const HEALTH: AdminHealth = {
  retentionBlockers: [],
  privateEndpointGaps: [],
  configFallbacks: [],
  kernel: { version: "0.1.0" },
  replicas: [
    { id: "kernel-7f9c2", roles: ["api"], version: "0.1.0", startedAt: T, httpReplicaId: "a" },
    { id: "kernel-1b04e", roles: ["api"], version: "0.1.0", startedAt: T, httpReplicaId: "b" },
    {
      id: "kernel-c55a1",
      roles: ["worker", "gateway"],
      version: "0.1.0",
      startedAt: T,
      httpReplicaId: null,
    },
  ],
  roles: { api: 2, worker: 1, gateway: 1 },
  queues: [
    QUEUE("cap-kernel-runs", { waiting: 3, active: 2, failed: 4, failedLastDay: 2 }),
    QUEUE("cap-kernel-subagent-runs", { active: 1 }),
    QUEUE("cap-kernel-channels", { waiting: 1, delayed: 2 }),
    QUEUE("cap-kernel-maintenance", { delayed: 6 }),
    QUEUE("cap-kernel-plugin-scope"),
    QUEUE("cap-kernel-titles"),
    QUEUE("cap-kernel-usage-report", { delayed: 1 }),
    QUEUE("cap-kernel-evals"),
  ],
  channels: { online: 5, offline: 1, webhook: 2, disabled: 1, error: 0 },
  devices: { online: 3, dialIn: 7, byProvider: [{ provider: "device-local", devices: 7 }] },
  sandboxes: {
    running: 4,
    suspended: 2,
    byProvider: [
      { provider: "sandbox-docker", running: 3 },
      { provider: "sandbox-e2b", running: 1 },
    ],
  },
  unavailable: [],
};

/** A day's tokens split over the five kinds (the chart sums them). */
const TOKENS = (n: number) => ({
  input: Math.round(n * 0.55),
  output: Math.round(n * 0.15),
  cacheRead: Math.round(n * 0.25),
  cacheWrite: Math.round(n * 0.03),
  embedding:
    n - Math.round(n * 0.55) - Math.round(n * 0.15) - Math.round(n * 0.25) - Math.round(n * 0.03),
});

const USAGE_DAYS: [string, number, number, number | null][] = [
  ["2026-11-04", 96, 2_840_000, 10.42],
  ["2026-11-05", 131, 3_610_000, 13.08],
  ["2026-11-06", 118, 3_020_000, 11.15],
  ["2026-11-07", 42, 1_180_000, 4.37],
  ["2026-11-08", 57, 1_450_000, 5.6],
  ["2026-11-09", 240, 6_200_000, 21.48],
  ["2026-11-10", 128, 3_400_000, 12.3],
];

const USAGE: AdminUsageWeek = {
  retentionCoverage: { usageIncompleteSince: null, runsIncompleteSince: null },
  from: "2026-11-03T16:00:00.000Z",
  to: "2026-11-10T16:00:00.000Z",
  tz: "Asia/Shanghai",
  days: USAGE_DAYS.map(([date, runs, tokens, cost]) => ({
    date,
    runs,
    tokens: TOKENS(tokens),
    images: 0,
    cost: {
      amounts: cost === null ? {} : { CNY: String(cost) },
      unpricedTokens: 0,
      historicalUnknownTokens: cost === null ? tokens : 0,
    },
  })),
  cost: { amounts: { CNY: "78.4" }, unpricedTokens: 0, historicalUnknownTokens: 150 },
  orgs: [
    {
      orgId: "o1",
      name: "Acme",
      runs: 402,
      tokens: 10_900_000,
      images: 0,
      cost: { amounts: { CNY: "39.85" }, unpricedTokens: 0, historicalUnknownTokens: 0 },
    },
    {
      orgId: "o2",
      name: "Globex",
      runs: 213,
      tokens: 6_120_000,
      images: 0,
      cost: { amounts: { CNY: "22.4" }, unpricedTokens: 0, historicalUnknownTokens: 0 },
    },
    {
      orgId: "o3",
      name: "Initech",
      runs: 118,
      tokens: 3_010_000,
      images: 0,
      cost: { amounts: {}, unpricedTokens: 0, historicalUnknownTokens: 150 },
    },
    {
      orgId: "o4",
      name: "Umbrella",
      runs: 61,
      tokens: 1_420_000,
      images: 0,
      cost: { amounts: { CNY: "5.18" }, unpricedTokens: 0, historicalUnknownTokens: 0 },
    },
  ],
  otherOrgs: {
    count: 3,
    runs: 18,
    tokens: 250_000,
    images: 0,
    cost: { amounts: { CNY: "0.97" }, unpricedTokens: 0, historicalUnknownTokens: 0 },
  },
};

const ISOLATION: Record<AdminIsolationStatus["state"], AdminIsolationStatus> = {
  not_configured: { state: "not_configured" },
  available: { state: "available", replicas: [], paused: [], privateEndpointGaps: [] },
  unknown: { state: "unknown", replicas: [], paused: [], privateEndpointGaps: [] },
  failing: {
    state: "failing",
    replicas: [
      {
        replicaId: "api-2",
        state: "failing",
        failedCheck: "postgres_socket",
        probedAt: T,
      },
      {
        replicaId: "gateway-1",
        state: "not_configured",
        failedCheck: null,
        probedAt: null,
      },
    ],
    paused: [
      {
        plugin: "team-reports",
        version: "1.2.0",
        replicas: ["api-2"],
        serving: "none",
        servingVersions: [],
      },
    ],
    privateEndpointGaps: [],
  },
};

/** A query cache holding the page's answers, never read again (no kernel behind the catalog). */
function seeded(state: AdminIsolationStatus["state"]): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } },
  });
  qc.setQueryData(meQuery().queryKey, ME);
  qc.setQueryData(adminOverviewQuery().queryKey, OVERVIEW);
  qc.setQueryData(adminInboxQuery().queryKey, INBOX);
  qc.setQueryData(adminAttentionQuery().queryKey, ATTENTION);
  qc.setQueryData(adminHealthQuery().queryKey, HEALTH);
  qc.setQueryData(adminIsolationQuery().queryKey, ISOLATION[state]);
  // under the zone the page reads it in (the browser's)
  qc.setQueryData(
    adminUsageQuery(new Intl.DateTimeFormat().resolvedOptions().timeZone).queryKey,
    USAGE,
  );
  qc.setQueryData(platformAuditQuery(platformAuditFirstPage()).queryKey, AUDIT);
  return qc;
}

/** `/dev/ui/pages/<page>`: one app page in the admin console's shell. */
export function PageCatalog({ route }: { route: PageRoute }) {
  // the automations pages are drawn by the catalog's index (not lazy)
  switch (route) {
    case "pages/admin-overview":
      return <AdminOverviewCatalog state="not_configured" />;
    case "pages/admin-overview-isolation-available":
      return <AdminOverviewCatalog state="available" />;
    case "pages/admin-overview-isolation-failing":
      return <AdminOverviewCatalog state="failing" />;
    case "pages/admin-overview-isolation-unknown":
      return <AdminOverviewCatalog state="unknown" />;
    case "pages/plugin-permission-restore":
      return <PermissionRestoreCatalog />;
    case "pages/app-reauthentication":
      return <AppReauthenticationCatalog />;
    case "pages/plugin-permission-review":
      return <PermissionReviewCatalog />;
    case "pages/plugin-permission-endpoints-configured":
      return <PermissionReviewCatalog endpoints="configured" />;
    case "pages/plugin-permission-endpoints-missing":
      return <PermissionReviewCatalog endpoints="missing" />;
    case "pages/plugin-permission-endpoints-undeclared":
      return <PermissionReviewCatalog endpoints="undeclared" />;
    default:
      return null;
  }
}

function AppReauthenticationCatalog() {
  const [client] = useState(() => {
    const query = new QueryClient({
      defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } },
    });
    query.setQueryData(maybeMeQuery().queryKey, ME);
    query.setQueryData(platformMetaQuery().queryKey, { name: "Capybara" });
    query.setQueryData(authSourcesQuery().queryKey, [
      { plugin: "example-sso", label: { en: "Example SSO", zh: "示例单点登录" } },
    ]);
    return query;
  });
  return (
    <QueryClientProvider client={client}>
      <RefHydrating readyTestId="app-reauthentication-ready" />
      <AppAuthorizeView
        query={{
          client: "desktop",
          redirect_uri: "capybara://auth/callback",
          code_challenge: "a".repeat(43),
          code_challenge_method: "S256",
          state: "preview",
          name: "Lab desktop",
          app_version: "1.0.0",
        }}
      />
    </QueryClientProvider>
  );
}

function AdminOverviewCatalog({ state }: { state: AdminIsolationStatus["state"] }) {
  const [client] = useState(() => seeded(state));
  const { onOpenCommands: _, ...sidebar } = sidebarProps(
    { active: "overview", context: "admin", level: "superAdmin" },
    // the console's real routes (the catalog has no kernel behind them); anything else goes nowhere
    (id) => ADMIN_PAGES.find((p) => p.id === id)?.href ?? "#",
  );
  return (
    <QueryClientProvider client={client}>
      <AppShell sidebar={sidebar} commands={COMMANDS}>
        {/* no polling: a query's own refetchInterval beats the client's defaults, and with no
            kernel behind the catalog a poll would only fail and turn the health stale */}
        <AdminOverviewView pollHealth={false} />
      </AppShell>
    </QueryClientProvider>
  );
}

const RESTORE_PLUGIN = "calendar-sync";
const RESTORE_CHOICES = [
  { key: "execution.full-access:server", realm: "server" as const },
  { key: "permissions.secrets" },
];
const RESTORE_REVIEW: ExtensionPermissionReview = {
  plugin: RESTORE_PLUGIN,
  revision: { version: "1.4.0", sha512: "a".repeat(128) },
  review: {
    ...PERMISSION_REVIEW_FIXTURE,
    acknowledge: [],
    display: {
      ...PERMISSION_REVIEW_FIXTURE.display,
      rows: PERMISSION_REVIEW_FIXTURE.display.rows.map((row) =>
        RESTORE_CHOICES.some(({ key }) => key === row.key) ? { ...row, change: "withdrawn" } : row,
      ),
    },
  },
  restoration: {
    hash: `restore:v1:${"a".repeat(64)}`,
    generation: 2,
    choices: RESTORE_CHOICES,
    disabledKeys: RESTORE_CHOICES.map(({ key }) => key),
  },
  confirmUrl: `/admin/plugins/extensions/${RESTORE_PLUGIN}/permissions`,
  isolation: "not_configured",
  placement: { server: "unavailable", browser: "none", device: "full-access" },
  privateEndpoints: { declared: [], undeclared: [] },
};

function PermissionRestoreCatalog() {
  const [client] = useState(() => {
    const qc = new QueryClient({
      defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } },
    });
    qc.setQueryData(meQuery().queryKey, ME);
    qc.setQueryData(extensionPermissionReviewQuery(RESTORE_PLUGIN).queryKey, RESTORE_REVIEW);
    qc.setQueryData(adminExtensionQuery(RESTORE_PLUGIN).queryKey, {
      reviewHash: RESTORE_REVIEW.review.hash,
      warnings: [],
    });
    return qc;
  });
  const { onOpenCommands: _, ...sidebar } = sidebarProps(
    { active: "plugins", context: "admin", level: "superAdmin" },
    (id) => ADMIN_PAGES.find((page) => page.id === id)?.href ?? "#",
  );
  return (
    <QueryClientProvider client={client}>
      <AppShell sidebar={sidebar} commands={COMMANDS}>
        <ExtensionPermissionConfirmView name={RESTORE_PLUGIN} />
      </AppShell>
    </QueryClientProvider>
  );
}
