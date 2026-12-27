"use client";

import {
  AppShell,
  AVATAR_PRESET_IDS,
  OverviewPage,
  PageLevelContext,
  Picker,
} from "@capybara-hq/design";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import AccountProfileView from "../../app/(app)/account/profile/view";
import AgentsView from "../../app/(app)/agents/view";
import AutomationsView from "../../app/(app)/automations/view";
import FilePreviewsView from "../../app/(app)/capabilities/file-previews/view";
import ConnectorsView from "../../app/(app)/connectors/view";
import ConversationsView from "../../app/(app)/conversations/view";
import FilesView from "../../app/(app)/files/view";
import InboxView from "../../app/(app)/inbox/view";
import PluginItemView from "../../app/(app)/plugins/[itemId]/view";
import DeploymentExtensionView from "../../app/(app)/plugins/extensions/[name]/view";
import OrgExtensionsView from "../../app/(app)/plugins/extensions/view";
import PluginsView from "../../app/(app)/plugins/view";
import AppearanceSettingsView from "../../app/(app)/settings/appearance/view";
import SkillsView from "../../app/(app)/skills/view";
import { useSelection } from "../../components/conversation/useSelection";
import { pathLevel } from "../../components/shell/levels";
import { activeNavOf, useNav } from "../../components/shell/nav";
import { usePagePath } from "../../components/shell/path";
import { type Session, SessionContext } from "../../components/shell/session";
import { useEnableAsk } from "../../components/use-enable-ask";
import type { Agent, ModelInfo, ProviderModels } from "../../lib/agents";
import type { AutomationListItem } from "../../lib/automations";
import type { OrgCatalogDetail, OrgCatalogItem } from "../../lib/catalog";
import type { ChannelConnection } from "../../lib/channels";
import type { ConnectorSummary } from "../../lib/connectors";
import type { Conversation, ConversationListRow } from "../../lib/conversations";
import type { OrgExtension } from "../../lib/extensions";
import type { InboxItem } from "../../lib/inbox";
import type { LibraryFileView } from "../../lib/library-files";
import { NO_FILTERS, pagedArgsOf, pagedUrlOf } from "../../lib/paged-url";
import type { OrgFilePreviewer } from "../../lib/previewers";
import { agentsQuery, agentTemplatesQuery } from "../../lib/query/agents";
import { authSourcesQuery } from "../../lib/query/auth";
import {
  acceptanceRulesQuery,
  automationsPageQuery,
  automationsQuery,
} from "../../lib/query/automations";
import {
  orgCatalogItemQuery,
  orgCatalogQuery,
  orgMarketplaceEntriesQuery,
} from "../../lib/query/catalog";
import { channelsQuery, orgExtensionsQuery } from "../../lib/query/channels";
import { orgComponentsQuery } from "../../lib/query/components";
import { connectorsQuery, modelsQuery } from "../../lib/query/conversation";
import { inboxQuery } from "../../lib/query/inbox";
import { libraryFilesQuery, libraryUsageQuery } from "../../lib/query/library";
import { membersQuery } from "../../lib/query/members";
import { orgFilePreviewersQuery, orgSettingsQuery } from "../../lib/query/settings";
import {
  conversationGroupsQuery,
  conversationListQuery,
  meQuery,
  readinessQuery,
} from "../../lib/query/shell";
import { skillsQuery } from "../../lib/query/skills";
import { orgThemesQuery, platformThemeQuery } from "../../lib/query/themes";
import { uiArrangementQuery } from "../../lib/query/ui";
import type { Me } from "../../lib/session";
import type { SkillSummary } from "../../lib/skills";
import { COMMANDS, firstPage } from "./fixtures";
import type { MemberPage } from "./routes";
import { sidebarProps } from "./shell-fixture";

/**
 * `/dev/ui/pages/member-<page>`: the member pages (agents, skills, connectors, automations'
 * list, files, conversations, inbox, account profile, the composer's model picker, a plugin
 * package page and its extension page) drawn from a seeded query cache in the workspace
 * shell (no kernel), for the responsive matrix (`visual/responsive.spec.ts`). A member role, so
 * the compact rows, the actions of each row and the page's own primary show as a person sees them.
 */

export const ORG = "o1";
export const T = "2026-11-10T08:30:00.000Z";
/** Within the day of the fixed "today" of the shots; the rows only show relative sections. */
export const RECENT = "2026-11-12T09:00:00.000Z";

export const ME: Me = {
  account: {
    id: "a1",
    displayName: "Grant",
    email: "grant@example.com",
    isSuperAdmin: false,
    avatarUrl: null,
    avatarSource: null,
  },
  via: "session",
  currentOrgId: ORG,
  memberships: [{ orgId: ORG, slug: "acme", name: "Acme", role: "member" }],
  canCreateOrg: false,
};

const AGENT_NAMES: [string, string, string][] = [
  ["ag1", "研究助手", "Reads sources and writes a short brief with citations."],
  ["ag2", "财务对账", "Matches invoices with the ledger and lists the differences."],
  ["ag3", "客服助手", "Drafts replies to support tickets in the house style."],
];

export const AGENTS: Agent[] = AGENT_NAMES.map(([id, name, description], i) => ({
  id,
  orgId: ORG,
  ownerAccountId: "a1",
  visibility: "org",
  memberIds: null,
  currentVersion: i + 1,
  profile: {
    avatar: { kind: "preset", id: AVATAR_PRESET_IDS[i % AVATAR_PRESET_IDS.length] ?? "" } as never,
    description,
    quickActions: [],
    updatedAt: T,
  },
  definition: {
    name,
    description,
    instructions: "",
    model: { provider: "fake", model: "fake" },
    fallback: null,
  },
  createdFrom: null,
  updatedAt: T,
}));

const SKILLS: SkillSummary[] = [
  ["sk1", "meeting-notes", "Turns a transcript into decisions and owners.", "org"],
  ["sk2", "invoice-check", "Checks an invoice against the purchase order.", "org"],
  ["sk3", "web-research", "Searches, reads and cites public pages.", "platform"],
].map(([id, name, description, origin]) => ({
  id: id as string,
  scope: "org",
  agentId: null,
  name: name as string,
  description: description as string,
  currentVersion: 2,
  createdBy: "a1",
  createdAt: T,
  updatedAt: T,
  origin: origin as "org" | "platform",
  shareable: false,
}));

const CONNECTORS: ConnectorSummary[] = [
  ["c1", "wiki", "公司 Wiki", "active"],
  ["c2", "tickets", "Ticket system", "active"],
  ["c3", "crm", "CRM", "disabled"],
].map(([id, slug, name, status]) => ({
  id: id as string,
  slug: slug as string,
  name: name as string,
  connector: "connector-mcp",
  endpoint: { url: `https://${slug}.example.com/mcp` },
  auth: { type: "bearer", ownership: "org" },
  status: status as "active" | "disabled",
  git: null,
  gitPushPolicy: "ask",
  createdAt: T,
  updatedAt: T,
})) as ConnectorSummary[];

const TASKS: [string, string, string, string][] = [
  ["s1", "每日简报", "ag1", "0 9 * * *"],
  ["s2", "对账检查", "ag2", "0 14 * * 1-5"],
  ["s3", "工单回顾", "ag3", "0 9 * * 2"],
];

export const AUTOMATIONS: AutomationListItem[] = TASKS.map(([id, name, agentId, expr]) => ({
  id,
  name,
  agentId,
  accountId: "a1",
  status: "active",
  pauseReason: null,
  trigger: { kind: "cron", expr, timeZone: "Asia/Shanghai" },
  mode: "new",
  jitterSeconds: 0,
  nextRunAt: "2026-11-13T01:00:00.000Z",
  orgId: ORG,
  prompt: "",
  conversationId: null,
  chat: null,
  model: null,
  effort: null,
  deviceId: null,
  pausedBy: null,
  expiresAt: null,
  consecutiveFailures: 0,
  deviceGrantRevision: 1,
  unattendedAsk: null,
  origin: "person",
  lastRun: null,
  createdAt: T,
  updatedAt: T,
  templateRef: null,
  templateUpdate: null,
  coalesceSeconds: null,
}));

const conversation = (id: string, agentId: string, title: string, at: string): Conversation => ({
  id,
  orgId: ORG,
  kind: "chat",
  external: null,
  agentId,
  title,
  titleSource: "generated",
  lastSeq: 4,
  activity: null,
  createdAt: at,
  updatedAt: at,
  deviceId: null,
});

const TITLES: [string, string, string][] = [
  ["cv1", "ag1", "Competitor pricing brief"],
  ["cv2", "ag2", "October ledger differences"],
  ["cv3", "ag3", "Refund wording for the new policy"],
  ["cv4", "ag1", "Interview notes summary"],
  ["cv5", "ag2", "Q3 invoice check"],
];

const CONVERSATIONS: ConversationListRow[] = TITLES.map(([id, agentId, title], i) => {
  const a = AGENTS.find((x) => x.id === agentId) as Agent;
  return {
    ...conversation(
      id,
      agentId,
      title,
      new Date(Date.parse(RECENT) - i * 86_400_000).toISOString(),
    ),
    agent: { id: a.id, name: a.definition.name, profile: a.profile },
  };
});

const INBOX_ITEMS: InboxItem[] = [
  {
    type: "skill_change",
    id: "ic1",
    createdAt: RECENT,
    skillChange: {
      id: "sc1",
      orgId: ORG,
      kind: "version",
      agent: { id: "ag1", name: "研究助手" },
      skillId: "sk1",
      name: "meeting-notes",
      description: "Turns a transcript into decisions and owners.",
      version: 3,
      files: [{ path: "SKILL.md", size: 1200 }],
      status: "pending",
      requestedBy: "a1",
      requestedByName: "Grant",
      requestedByAvatarUrl: null,
      requestedInConversation: null,
      conversationPath: null,
      decidedBy: null,
      decidedAt: null,
      createdAt: RECENT,
    },
  },
  {
    type: "automation_attention",
    id: "s2:paused",
    createdAt: T,
    attention: {
      taskId: "s2",
      name: "对账检查",
      reason: "failed",
      pausedBy: null,
      missing: [],
      needsRole: [],
      needsAdmin: [],
      error: "The ledger export was empty.",
    },
  },
];

const libraryFile = (
  id: string,
  name: string,
  contentType: string,
  size: number,
  at: string,
  agentId: string | null,
): LibraryFileView => ({
  id,
  name,
  contentType,
  size,
  origin: agentId === null ? "upload" : "delivered",
  agentId,
  sourceConversation:
    agentId === null ? null : { id: "cv1", title: TITLES[0]?.[2] ?? null, deleted: false },
  versions: 1,
  createdAt: at,
  previewable: contentType.startsWith("image/")
    ? "image"
    : contentType.startsWith("text/")
      ? "text"
      : null,
});

const day = (n: number) => new Date(Date.parse(RECENT) - n * 86_400_000).toISOString();

const LIBRARY: LibraryFileView[] = [
  libraryFile("fl1", "Competitor pricing brief.pdf", "application/pdf", 2_400_000, RECENT, "ag1"),
  libraryFile("fl2", "Funnel chart.png", "image/png", 312_000, RECENT, "ag2"),
  libraryFile("fl3", "Interview notes.md", "text/markdown", 18_000, day(2), null),
  libraryFile("fl4", "Store sales.xlsx", "application/vnd.ms-excel", 1_100_000, day(3), "ag2"),
  libraryFile("fl5", "Supplier agreement.docx", "application/msword", 204_000, day(20), null),
];

/** A chat model of the picker page (no parameters: the picker reads only names). */
const chatModel = (id: string, displayName: string): ModelInfo => ({
  id,
  displayName,
  kind: "chat",
  contextWindow: 200_000,
  capabilities: { reasoning: false },
  parameters: [],
});

/**
 * The org's chat models of the picker page: two usable, one the org turned off that the member
 * may ask for ("Ask to turn on") and one already asked for (pending).
 */
const MODEL_PROVIDERS: ProviderModels[] = [
  {
    provider: "northstar",
    displayName: { en: "Northstar", zh: "Northstar" },
    icon: null,
    models: [
      chatModel("northstar-standard", "Northstar Standard"),
      chatModel("northstar-mini", "Northstar Mini"),
    ],
    requestableModels: [
      {
        ...chatModel("northstar-vision", "Northstar Vision"),
        requestable: true,
        pendingRequestId: null,
      },
      {
        ...chatModel("northstar-audio", "Northstar Audio"),
        requestable: true,
        pendingRequestId: "rq1",
      },
    ],
  },
];

/** The picker page's agent: the first fixture agent on Northstar Standard. */
const PICKER_AGENT: Agent | undefined = AGENTS[0] && {
  ...AGENTS[0],
  definition: {
    ...AGENTS[0].definition,
    model: { provider: "northstar", model: "northstar-standard" },
  },
};

/**
 * The composer's model picker drawn open in place, from the real selection hook: the usable
 * models to choose, then the off ones as unavailable rows with "Ask to turn on" or the pending
 * state (org-usable spec "Members and guests").
 */
function ModelPickerPage() {
  const t = useTranslations("chat");
  const scope = usePagePath("home");
  const providers = useQuery(modelsQuery(ORG)).data?.providers;
  const ask = useEnableAsk(ORG);
  const { modelPicker } = useSelection(providers, PICKER_AGENT, undefined, {
    newConversation: true,
    ask,
  });
  return (
    <OverviewPage header={{ path: [...scope, { label: t("pickModel") }], title: t("pickModel") }}>
      <Picker {...modelPicker} referenceOpen referenceSide="bottom" searchable />
    </OverviewPage>
  );
}

/** The layout's session (no kernel behind it: nothing reloads or switches). */
export const SESSION: Session = {
  me: ME,
  reload: async () => {},
  switchOrg: async () => {},
};

/**
 * The Plugins surface's rows: a builtin locked row, on, off and a failed setup (the mockups); the
 * admin pages' and the member's plugins page.
 */
export const PLUGIN_CATALOG: OrgCatalogItem[] = (
  [
    ["skills-core", "Core skills", true, "on", undefined],
    ["search-web", "Web search", false, "on", undefined],
    ["lark", "Lark", false, "on", undefined],
    ["model-fake", "Scripted model", false, "off", undefined],
    ["memory", "Memory", false, "on", "install_failed"],
  ] as const
).map(([name, en, builtin, state, setup]) => ({
  id: `item-${name}`,
  name,
  publisher: "capybara",
  displayName: { en, zh: en },
  description: "",
  descriptionZh: null,
  scope: builtin ? "all" : "optional",
  builtin,
  disabled: false,
  owner: { kind: "platform" },
  shareable: false,
  latestVersion: "1.0.0",
  versions: ["1.0.0"],
  source: "bootstrap",
  contentChanged: false,
  componentCounts: {
    extension: builtin ? 0 : 1,
    skills: builtin ? 4 : 0,
    connectorTemplates: 0,
    agentTemplates: 0,
    themes: 0,
  },
  sourceFormat: "capybara",
  updatedAt: RECENT,
  state,
  switchable: !builtin,
  notDeployed: false,
  ...(setup !== undefined ? { setup } : {}),
  installed:
    state === "on"
      ? { pluginInstallId: `pi-${name}`, version: "1.0.0", upgradeAvailable: null }
      : null,
  request: null,
})) as OrgCatalogItem[];

/**
 * The org's file previewers (personalization › file previews), as the official file preview plugin declares them
 * (code, archives, spreadsheets, documents, PDF, SVG) plus a second PDF previewer, so the page
 * shows rows alone for their formats and one format group with its order.
 */
const PREVIEWERS: OrgFilePreviewer[] = (
  [
    {
      id: "code",
      title: { zh: "代码", en: "Code" },
      accepts: {
        mimeTypes: ["text/plain", "application/json"],
        extensions: [".ts", ".tsx", ".py", ".json", ".go", ".rs", ".java"],
      },
    },
    {
      id: "archive",
      title: { zh: "压缩包", en: "Archive" },
      accepts: { extensions: [".zip", ".jar"] },
    },
    {
      id: "sheet",
      title: { zh: "表格", en: "Spreadsheet" },
      accepts: { extensions: [".xlsx", ".xlsm"] },
      disabled: true,
    },
    { id: "docx", title: { zh: "文档", en: "Document" }, accepts: { extensions: [".docx"] } },
    {
      id: "pdf",
      title: { zh: "PDF", en: "PDF" },
      accepts: { mimeTypes: ["application/pdf"], extensions: [".pdf"] },
    },
    {
      id: "svg",
      title: { zh: "SVG", en: "SVG" },
      accepts: { mimeTypes: ["image/svg+xml"], extensions: [".svg"] },
    },
    {
      id: "pdf-viewer",
      plugin: "office-preview",
      title: { zh: "文档查看器", en: "Document viewer" },
      accepts: { mimeTypes: ["application/pdf"], extensions: [".pdf"] },
    },
  ] as (Pick<OrgFilePreviewer, "id" | "title" | "accepts"> & {
    plugin?: string;
    disabled?: boolean;
  })[]
).map((p, position) => ({
  plugin: "file-preview",
  kind: "view",
  maxBytes: 10_000_000,
  disabled: false,
  ...p,
  position,
}));

export function seeded(): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } },
  });
  qc.setQueryData(meQuery().queryKey, ME);
  qc.setQueryData(readinessQuery(ORG).queryKey, {
    modelProvider: "ready",
    orgFixableProviders: [],
    unusableProviders: [],
    agents: AGENTS.length,
  });
  qc.setQueryData(authSourcesQuery().queryKey, []);
  qc.setQueryData(agentsQuery(ORG).queryKey, { agents: AGENTS });
  qc.setQueryData(agentTemplatesQuery(ORG).queryKey, { templates: [] });
  qc.setQueryData(membersQuery(ORG).queryKey, {
    members: [
      {
        accountId: ME.account.id,
        displayName: ME.account.displayName,
        email: ME.account.email,
        avatarUrl: ME.account.avatarUrl,
        role: "member",
        anonymous: false,
      },
    ],
  });
  for (const kind of ["agent_template", "skill", "connector_template"] as const) {
    qc.setQueryData(orgComponentsQuery(ORG, { kind }).queryKey, { components: [] });
  }
  qc.setQueryData(skillsQuery(ORG).queryKey, { skills: SKILLS });
  qc.setQueryData(connectorsQuery(ORG).queryKey, { connectors: CONNECTORS });
  qc.setQueryData(modelsQuery(ORG).queryKey, { providers: MODEL_PROVIDERS });
  qc.setQueryData(orgSettingsQuery(ORG).queryKey, {
    settings: { automations: { enabled: true, minIntervalMinutes: 60 } },
  });
  qc.setQueryData(automationsQuery(ORG).queryKey, { items: AUTOMATIONS });
  qc.setQueryData(
    automationsPageQuery(ORG, "mine", pagedArgsOf(pagedUrlOf({}, NO_FILTERS))).queryKey,
    firstPage(AUTOMATIONS),
  );
  qc.setQueryData(acceptanceRulesQuery(ORG).queryKey, { items: [], directedDefault: "auto" });
  qc.setQueryData(conversationListQuery(ORG).queryKey, {
    facets: [
      ...new Map(
        CONVERSATIONS.flatMap(({ agent }) =>
          agent ? [[agent.id, { kind: "agent" as const, agent }] as const] : [],
        ),
      ).values(),
    ],
    conversations: CONVERSATIONS,
    next: null,
    total: 42,
  });
  qc.setQueryData(conversationGroupsQuery(ORG).queryKey, {
    recentAgentIds: [...new Set(CONVERSATIONS.flatMap((c) => (c.agent ? [c.agent.id] : [])))],
    archivedCount: 0,
    groups: [
      {
        key: "loc_unbound",
        location: { kind: "unbound" },
        canNew: false,
        total: CONVERSATIONS.length,
        latestAt: RECENT,
        conversations: CONVERSATIONS,
        more: false,
        next: null,
      },
    ],
    next: null,
  });
  qc.setQueryData(inboxQuery(ORG).queryKey, { items: INBOX_ITEMS, truncated: false });
  qc.setQueryData(libraryFilesQuery(ORG).queryKey, { files: LIBRARY, next: null });
  // the member's plugins page reads the list (no switches, uploads or admin sections)
  qc.setQueryData(orgCatalogQuery(ORG).queryKey, { items: PLUGIN_CATALOG });
  qc.setQueryData(orgExtensionsQuery(ORG).queryKey, { extensions: [] });
  qc.setQueryData(orgMarketplaceEntriesQuery(ORG, "", "").queryKey, { items: [] });
  // Org settings › Appearance: the built-in theme only, no arrangement, two file previewers (one off)
  qc.setQueryData(orgThemesQuery(ORG).queryKey, {
    themes: [],
    resolved: null,
    org: { id: null, personal: "allowed" },
  });
  qc.setQueryData(orgComponentsQuery(ORG, { kind: "theme" }).queryKey, { components: [] });
  qc.setQueryData(platformThemeQuery().queryKey, null);
  qc.setQueryData(uiArrangementQuery(ORG).queryKey, []);
  qc.setQueryData(orgFilePreviewersQuery(ORG).queryKey, { items: PREVIEWERS });
  qc.setQueryData(libraryUsageQuery(ORG).queryKey, {
    bytes: LIBRARY.reduce((n, f) => n + f.size, 0),
    files: LIBRARY.length,
  });
  return qc;
}

/** The plugin the member's package and extension pages draw: Lark, a channel. */
const LARK_ITEM = "item-lark";

/**
 * What a member reads on Lark's package and extension pages: the catalog detail, its components,
 * the org's extensions as the kernel projects them for a member (no permissions or client data;
 * `permissions` as the list reader fills it) and the org's Lark connections (one the member made).
 */
function withLark(qc: QueryClient): QueryClient {
  const lark = PLUGIN_CATALOG.find((i) => i.id === LARK_ITEM);
  if (lark !== undefined) {
    const detail: OrgCatalogDetail = {
      item: { ...lark, description: "Chat with your agents in Lark groups and direct messages." },
      hasIcon: false,
      extension: "lark",
      templates: [],
      dependencies: [],
      skills: [],
      agents: [],
    };
    qc.setQueryData(orgCatalogItemQuery(ORG, LARK_ITEM).queryKey, detail);
  }
  qc.setQueryData(orgComponentsQuery(ORG, { itemId: LARK_ITEM }).queryKey, { components: [] });
  const ext: OrgExtension = {
    plugin: "lark",
    displayName: null,
    version: "0.9.3",
    enabled: true,
    configurable: true,
    permissions: [],
    provides: ["channel@1"],
    needsConfig: false,
    available: true,
    switchable: true,
    catalogItem: { itemId: LARK_ITEM, scope: "optional" },
    pluginUsable: true,
    canonicalItemId: LARK_ITEM,
    sourceItemIds: [LARK_ITEM],
    overrideState: "following",
  };
  qc.setQueryData(orgExtensionsQuery(ORG).queryKey, { extensions: [ext] });
  const channel = (id: string, name: string, createdBy: string, agentId: string) => ({
    id,
    orgId: ORG,
    plugin: "lark",
    name,
    agentId,
    unboundPolicy: "bind" as const,
    status: "active" as const,
    inboundMode: "long_connection" as const,
    processDisplay: null,
    webhookSupported: false,
    webhookUrl: null,
    lastError: null,
    hasError: false,
    botUserId: null,
    tenantId: null,
    config: {},
    secrets: [],
    createdBy,
    createdAt: T,
    updatedAt: T,
  });
  qc.setQueryData(channelsQuery(ORG).queryKey, {
    channels: [
      channel("ch1", "My Lark bot", ME.account.id, AGENTS[0]?.id ?? "ag1"),
      channel("ch2", "Support bot", "someone-else", AGENTS[1]?.id ?? "ag1"),
    ] as ChannelConnection[],
  });
  return qc;
}

/** The app route each catalog page stands for (its navigation level, levels.ts). */
const ROUTE: Record<MemberPage, string> = {
  agents: "/agents",
  skills: "/skills",
  connectors: "/connectors",
  plugins: "/plugins",
  appearance: "/settings/appearance",
  automations: "/automations",
  files: "/files",
  conversations: "/conversations",
  inbox: "/inbox",
  profile: "/account/profile",
  "model-picker": "/",
  plugin: `/plugins/${LARK_ITEM}`,
  extension: "/plugins/extensions/lark",
  "org-extensions": "/plugins/extensions",
  "file-previews": "/capabilities/file-previews",
};

function Page({ page }: { page: MemberPage }) {
  switch (page) {
    case "agents":
      return <AgentsView />;
    case "skills":
      return <SkillsView />;
    case "connectors":
      return <ConnectorsView />;
    case "plugins":
      return <PluginsView staging={null} />;
    case "appearance":
      return <AppearanceSettingsView />;
    case "automations":
      return (
        <AutomationsView
          initial={{ view: "list", range: "week", date: null, scope: "mine", rules: false }}
          listInitial={pagedUrlOf({}, NO_FILTERS)}
        />
      );
    case "files":
      return <FilesView initial={{ origin: "", agent: "", type: "", q: "" }} />;
    case "conversations":
      return <ConversationsView />;
    case "inbox":
      return <InboxView />;
    case "profile":
      return <AccountProfileView />;
    case "model-picker":
      return <ModelPickerPage />;
    case "plugin":
      return <PluginItemView itemId={LARK_ITEM} />;
    case "org-extensions":
      return <OrgExtensionsView />;
    case "file-previews":
      return <FilePreviewsView />;
    case "extension":
      return <DeploymentExtensionView name="lark" />;
  }
}

/** A member page in the workspace shell. */
export function MemberPageCatalog({ page }: { page: MemberPage }) {
  const [client] = useState(() =>
    ["plugin", "extension", "org-extensions"].includes(page) ? withLark(seeded()) : seeded(),
  );
  const active = activeNavOf(ROUTE[page]);
  const customize = active === "personalize";
  const { primary, more, inbox, commands } = useNav(0, "member");
  const { onOpenCommands: _, ...sidebar } = sidebarProps(
    { active: customize ? active : page, level: "guest" },
    () => "#",
  );
  const catalogSidebar =
    customize && sidebar.context.kind === "work"
      ? { ...sidebar, context: { ...sidebar.context, primary, more, inbox, moreExtensions: [] } }
      : sidebar;
  return (
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={SESSION}>
        <AppShell sidebar={catalogSidebar} commands={customize ? commands : COMMANDS}>
          {/* the page's real route's navigation level, as the app frame sets it */}
          <PageLevelContext.Provider value={pathLevel(ROUTE[page])}>
            <Page page={page} />
          </PageLevelContext.Provider>
        </AppShell>
      </SessionContext.Provider>
    </QueryClientProvider>
  );
}
