"use client";

import { AppShell } from "@capybara-hq/design";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import PluginEnableView from "../../app/(app)/plugins/[itemId]/enable/view";
import type { OrgCatalogDetail } from "../../lib/catalog";
import { orgCatalogItemQuery } from "../../lib/query/catalog";
import { orgExtensionsQuery } from "../../lib/query/channels";
import { orgComponentsQuery } from "../../lib/query/components";
import { meQuery, readinessQuery } from "../../lib/query/shell";
import { COMMANDS } from "./fixtures";
import { sidebarProps } from "./shell-fixture";

const orgId = "disclosure-org";
const itemId = "endpoint-tools";
const approvedAt = "2026-12-05T08:00:00.000Z";

const detail: OrgCatalogDetail = {
  item: {
    id: itemId,
    name: itemId,
    publisher: "Capybara",
    displayName: { en: "Endpoint Tools", zh: "端点工具" },
    description: "Adds tools that connect to the organization’s endpoints.",
    descriptionZh: "添加连接到组织端点的工具。",
    scope: "optional",
    builtin: false,
    disabled: false,
    owner: { kind: "platform" },
    shareable: false,
    latestVersion: "1.2.0",
    versions: ["1.2.0"],
    source: "npm",
    contentChanged: false,
    componentCounts: {
      extension: 1,
      skills: 0,
      connectorTemplates: 0,
      agentTemplates: 0,
      themes: 0,
    },
    sourceFormat: "capybara",
    updatedAt: approvedAt,
    state: "off",
    switchable: true,
    notDeployed: false,
    installed: null,
    request: null,
  },
  fullAccessDisclosure: {
    approvedRevision: { version: "1.2.0" },
    realms: ["server", "browser"],
    reasons: ["host_no_isolation", "client_code"],
    approverAuthority: "super_admin",
    approvedAt,
  },
  hasIcon: false,
  extension: itemId,
  templates: [],
  dependencies: [],
  skills: [],
  agents: [],
};

function seed() {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  qc.setQueryData(meQuery().queryKey, {
    account: {
      id: "admin",
      displayName: "Grant",
      email: null,
      isSuperAdmin: false,
      avatarUrl: null,
      avatarSource: null,
    },
    via: "session",
    currentOrgId: orgId,
    memberships: [{ orgId, slug: "acme", name: "Acme", role: "owner" }],
    canCreateOrg: false,
  });
  qc.setQueryData(readinessQuery(orgId).queryKey, { modelProvider: "ready", agents: 1 });
  qc.setQueryData(orgCatalogItemQuery(orgId, itemId).queryKey, detail);
  qc.setQueryData(orgExtensionsQuery(orgId).queryKey, { extensions: [] });
  qc.setQueryData(orgComponentsQuery(orgId, { itemId }).queryKey, { components: [] });
  return qc;
}

export function FullAccessDisclosureCatalog() {
  const [client] = useState(seed);
  const { onOpenCommands: _, ...sidebar } = sidebarProps({ active: "plugins" }, () => "#");
  return (
    <QueryClientProvider client={client}>
      <AppShell sidebar={sidebar} commands={COMMANDS}>
        <PluginEnableView itemId={itemId} />
      </AppShell>
    </QueryClientProvider>
  );
}
