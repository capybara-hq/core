"use client";

import {
  AppShell,
  Badge,
  Button,
  CellTitle,
  type Column,
  DataTable,
  DetailPage,
  EmptyState,
  FormSection,
  type IconName,
  ItemList,
  ItemListItem,
  KeyValue,
  ListPage,
  PageLevelContext,
  type SettingsNavGroup,
  SettingsPage,
  type SidebarContext,
  type SidebarNavGroup,
  type SidebarNavItem,
  Stack,
  StatusMark,
  Switch,
  Text,
  TextLink,
} from "@capybara-hq/design";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import {
  type CapabilityId,
  type CapabilityPrototypeView,
  EXTENSIONS,
  type ExtensionRow,
  isCapability,
  PROVIDER_FIXTURES,
} from "./capability-prototype-data";
import { COMMANDS } from "./fixtures";
import { sidebarProps } from "./shell-fixture";

const root = "/dev/ui/pages";
const proto = (id: CapabilityPrototypeView) => `${root}/proto-cap-${id}`;
const fixture = (page: string) => `${root}/${page}`;
const extensionHref = (id: string) => `${proto("extension")}?extension=${id}`;

function navItem(id: string, label: string, icon: IconName, href: string): SidebarNavItem {
  return { id, label, icon, href };
}

const capabilityItems: SidebarNavItem[] = [
  navItem("models", "模型", "cpu", proto("models")),
  navItem("channels", "渠道", "channel", proto("channels")),
  navItem("web-tools", "网页工具", "globe", proto("web-tools")),
  navItem("devices", "设备", "terminal", proto("devices")),
  navItem("login", "登录方式", "lock", proto("login")),
  navItem("directory", "通讯录", "user", proto("directory")),
  navItem("previews", "文件预览", "file", proto("previews")),
  navItem("context", "上下文", "lightbulb", proto("context")),
  navItem("local-agents", "本机智能体", "agent", proto("local-agents")),
  navItem("triggers", "触发源", "zap", proto("triggers")),
];

const platformCapabilityNav: SettingsNavGroup[] = [{ group: "能力", items: capabilityItems }];

const adminGroups: SidebarNavGroup[] = [
  {
    id: "operations",
    label: "运营",
    items: [
      navItem("overview", "概览", "home", fixture("admin-overview")),
      navItem("inbox", "收件箱", "inbox", fixture("member-inbox")),
      navItem("audit", "审计日志", "list-checks", fixture("platform-audit")),
    ],
  },
  {
    id: "access",
    label: "账号与组织",
    items: [
      navItem("accounts", "账号", "user", fixture("member-profile")),
      navItem("orgs", "组织", "building", fixture("platform-orgs")),
    ],
  },
  {
    id: "capabilities",
    label: "功能",
    items: [
      navItem("marketplace", "市场", "store", proto("marketplace")),
      navItem("packages", "插件", "catalog", fixture("platform-plugins")),
      navItem("extensions", "扩展", "extension", proto("extensions")),
      navItem("agents", "智能体", "agent", fixture("platform-agent-templates")),
      navItem("skills", "技能", "skills", fixture("member-skills")),
      navItem("connectors", "连接器", "connector", fixture("member-connectors")),
      navItem("hub", "能力", "sliders", proto("hub")),
    ],
  },
  {
    id: "settings",
    label: "设置",
    items: [
      navItem("themes", "主题", "sun", fixture("org-appearance")),
      navItem("push", "推送", "zap", proto("push")),
      navItem("storage", "存储", "archive", proto("storage")),
      navItem("usage", "用量", "gauge", proto("usage")),
      navItem("settings", "部署设置", "settings", fixture("platform-settings")),
    ],
  },
];

function orgFeatureNav(member: boolean): SettingsNavGroup[] {
  return [
    {
      group: "功能",
      items: [
        ...(!member ? [{ id: "org-market", label: "市场", href: proto("org-market") }] : []),
        { id: "plugins", label: "插件", href: fixture(member ? "member-plugins" : "org-plugins") },
        {
          id: "extensions",
          label: "扩展",
          href: proto(member ? "member-extensions" : "org-extensions"),
        },
        { id: "agents", label: "智能体", href: fixture("member-agents") },
        { id: "skills", label: "技能", href: fixture("member-skills") },
        { id: "connectors", label: "连接器", href: fixture("member-connectors") },
        { id: "capabilities", label: "能力", href: proto(member ? "member-channels" : "org") },
      ],
    },
  ];
}

function orgCapabilityNav(member: boolean): SettingsNavGroup[] {
  return [
    {
      group: "能力",
      items: [
        { id: "channels", label: "渠道", href: proto(member ? "member-channels" : "org-channels") },
        ...(!member
          ? [
              { id: "models", label: "模型", href: proto("org-models") },
              { id: "web-tools", label: "网页工具", href: proto("org") },
            ]
          : []),
        {
          id: "previews",
          label: "文件预览",
          href: proto(member ? "member-previews" : "org-previews"),
        },
        ...(!member
          ? [
              { id: "context", label: "上下文", href: proto("org-context") },
              { id: "triggers", label: "触发源", href: proto("org-triggers") },
            ]
          : []),
      ],
    },
  ];
}

const stateLabel = { failed: "运行失败", setup: "待配置", running: "运行中", stopped: "已停用" };
const runStatus = {
  failed: "failed",
  setup: "waiting",
  running: "success",
  stopped: "cancelled",
} as const;

function platformHead(title: string, description: string, back = proto("nav")) {
  return { title, description, path: [{ label: "平台", href: back }, { label: title }] };
}

function StateBadge({ row }: { row: ExtensionRow }) {
  return <StatusMark status={runStatus[row.state]} label={stateLabel[row.state]} />;
}

function ExtensionList({ org = false, member = false }: { org?: boolean; member?: boolean }) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const rows = EXTENSIONS.filter(
    (row) =>
      (!org || ["lark", "jina", "project-context", "openapi"].includes(row.id)) &&
      (filter === "all" || row.state === filter) &&
      [row.name, row.bundle, row.points]
        .join(" ")
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  );
  const columns: Column<ExtensionRow>[] = [
    {
      key: "name",
      header: "扩展",
      compact: "title",
      width: 170,
      cell: (row) => (
        <TextLink
          href={
            org ? fixture(member ? "member-extension" : "org-extension") : extensionHref(row.id)
          }
        >
          <CellTitle title={row.name} initial={row.name.charAt(0)} />
        </TextLink>
      ),
    },
    {
      key: "state",
      header: "运行状态",
      compact: "trailing",
      fit: true,
      cell: (row) => <StateBadge row={row} />,
    },
    {
      key: "points",
      header: "能力",
      compact: "subtitle",
      width: 170,
      wrap: true,
      cell: (row) => row.points,
    },
    {
      key: "reason",
      header: "诊断",
      compact: "meta",
      wrap: true,
      cell: (row) => row.reason,
    },
    {
      key: "package",
      header: "插件包",
      compact: "meta",
      width: 205,
      cell: (row) => (
        <TextLink
          href={fixture(org ? (member ? "member-plugins" : "org-plugins") : "platform-plugins")}
        >
          {row.bundle.replace("@capybara-hq/", "")}
        </TextLink>
      ),
    },
    {
      key: "version",
      header: "运行版本",
      compact: "meta",
      fit: true,
      cell: (row) => <Text variant="small">{row.state === "running" ? row.version : "—"}</Text>,
    },
  ];
  return (
    <ListPage
      header={{
        ...(org
          ? {
              title: "扩展",
              description: "查看本组织可用的扩展。",
              path: [{ label: "功能", href: proto(member ? "member" : "org") }, { label: "扩展" }],
            }
          : platformHead("扩展", "查看扩展的运行状态、能力与所属插件包。")),
        search: { label: "搜索扩展、插件包或能力", value: search, onChange: setSearch },
        ...(org
          ? {}
          : {
              actions: [
                { variant: "default" as const, label: "浏览市场", href: proto("marketplace") },
              ],
            }),
      }}
      {...(org
        ? { sectionNav: { nav: orgFeatureNav(member), active: "extensions" } }
        : {
            callout: {
              tone: "warn" as const,
              children: "Slack 运行失败，Amazon Bedrock 需要配置。",
            },
          })}
      scope={{
        label: "运行状态",
        options: [
          { value: "all", label: "全部" },
          { value: "failed", label: "运行失败" },
          { value: "setup", label: "待配置" },
          { value: "running", label: "运行中" },
          { value: "stopped", label: "已停用" },
        ],
        value: filter,
        onChange: setFilter,
      }}
    >
      <DataTable columns={columns} rows={rows} rowKey={(row) => row.id} label="扩展" />
    </ListPage>
  );
}

function ExtensionDetail({ extension }: { extension: string | null }) {
  const row = EXTENSIONS.find((candidate) => candidate.id === (extension ?? "slack"));
  if (!row) return <EmptyState text="找不到扩展" size="page" />;
  return <ExtensionRun key={row.id} row={row} />;
}

function ExtensionRun({ row }: { row: ExtensionRow }) {
  const [running, setRunning] = useState(row.state !== "stopped");
  return (
    <DetailPage
      header={{
        title: row.name,
        description: "扩展运行与配置",
        status: <StateBadge row={running ? row : { ...row, state: "stopped" }} />,
        path: [
          { label: "平台", href: proto("nav") },
          { label: "扩展", href: proto("extensions") },
          { label: row.name },
        ],
      }}
    >
      <FormSection id="run" title="运行状态">
        <Stack gap={12}>
          {row.reason ? <Text variant="prose">{row.reason}</Text> : null}
          <ItemList label="扩展状态">
            <ItemListItem
              title="启用扩展"
              actions={<Switch checked={running} onChange={setRunning} label="启用扩展" />}
              meta="控制扩展的运行以及它所提供的能力。"
            />
          </ItemList>
          <KeyValue
            rows={[
              { k: "能力", v: row.points },
              { k: "版本", v: row.version },
              {
                k: "插件包",
                v: <TextLink href={fixture("platform-plugins")}>{row.bundle}</TextLink>,
              },
            ]}
          />
        </Stack>
      </FormSection>
    </DetailPage>
  );
}

const marketEntries = [
  {
    name: "Slack",
    description: "消息渠道、登录与通讯录",
    source: "官方市场",
    version: "v0.1.0-rc.24",
    status: "可更新",
  },
  {
    name: "Jina",
    description: "智能体网页搜索与读取",
    source: "官方市场",
    version: "v0.1.0",
    status: "已导入",
  },
  {
    name: "Brave Search",
    description: "通用网页搜索服务",
    source: "官方市场",
    version: "v0.1.0",
    status: "已导入",
  },
  {
    name: "Tavily",
    description: "面向智能体的搜索服务",
    source: "社区市场",
    version: "v0.1.0",
    status: "可导入",
  },
];

const marketSources = [
  {
    name: "官方市场",
    description: "capybara-hq/plugins",
    source: "Git",
    version: "",
    status: "已同步",
  },
  {
    name: "社区市场",
    description: "community/capybara-plugins",
    source: "Git",
    version: "",
    status: "需要刷新",
  },
];

function Market({ sources = false, org = false }: { sources?: boolean; org?: boolean }) {
  const [search, setSearch] = useState("");
  const title = sources ? "市场来源" : "市场";
  const rows = (sources ? marketSources : marketEntries)
    .filter((row) => !org || row.status === "已导入")
    .filter((row) => row.name.toLowerCase().includes(search.trim().toLowerCase()));
  const columns: Column<(typeof rows)[number]>[] = [
    {
      key: "name",
      header: sources ? "来源" : "插件",
      compact: "title",
      cell: (row) => (
        <CellTitle title={row.name} initial={row.name.charAt(0)} description={row.description} />
      ),
    },
    {
      key: "source",
      header: sources ? "类型" : "来源",
      compact: "subtitle",
      cell: (row) => row.source,
    },
    ...(!sources
      ? [
          {
            key: "version",
            header: "版本",
            compact: "meta" as const,
            fit: true,
            cell: (row: (typeof rows)[number]) => row.version,
          },
        ]
      : []),
    {
      key: "status",
      header: "状态",
      compact: "trailing",
      fit: true,
      cell: (row) => (
        <Badge tone={row.status === "需要刷新" ? "warn" : "default"}>
          {org ? "可启用" : row.status}
        </Badge>
      ),
    },
  ];
  return (
    <ListPage
      header={{
        ...platformHead(
          title,
          org
            ? "浏览平台已导入、可在本组织启用的插件。"
            : sources
              ? "管理提供插件的市场来源。"
              : "浏览已连接市场提供的插件，再选择要导入的平台版本。",
          org ? proto("org") : proto("nav"),
        ),
        ...(org
          ? {}
          : {
              tabs: [
                { id: "browse", label: "浏览插件", href: proto("marketplace") },
                { id: "sources", label: "市场来源", href: proto("market-sources") },
              ],
              activeTab: sources ? "sources" : "browse",
            }),
        search: { label: sources ? "搜索来源" : "搜索插件", value: search, onChange: setSearch },
      }}
      {...(org ? { sectionNav: { nav: orgFeatureNav(false), active: "org-market" } } : {})}
    >
      <DataTable columns={columns} rows={rows} rowKey={(row) => row.name} label={title} />
    </ListPage>
  );
}

function ProviderSection({
  id,
  org = false,
  readOnly = false,
}: {
  id: CapabilityId;
  org?: boolean;
  readOnly?: boolean;
}) {
  const capability = PROVIDER_FIXTURES[id];
  const [enabled, setEnabled] = useState(
    Object.fromEntries(capability.providers.map((provider) => [provider.extension, provider.on])),
  );
  const [selected, setSelected] = useState<string | null>(
    id === "web-fetch" || !org ? "jina" : "brave",
  );
  const [model, setModel] = useState(false);
  const selectable = "selectable" in capability;
  const providers =
    org && selectable
      ? capability.providers.filter((provider) => provider.on)
      : capability.providers;
  return (
    <FormSection id="providers" title={capability.section}>
      <ItemList label={capability.section}>
        {providers.map((provider) => {
          const on = enabled[provider.extension] === true;
          const isDefault = selectable && on && selected === provider.extension;
          return (
            <ItemListItem
              key={provider.extension}
              title={provider.name}
              mark={{ text: provider.name }}
              {...(org ? {} : { href: extensionHref(provider.extension) })}
              meta={provider.description}
              marks={
                isDefault ? (
                  <Badge tone="accent">{org ? "组织默认" : "平台默认"}</Badge>
                ) : id === "storage" ? (
                  <Badge tone="accent">可用</Badge>
                ) : (
                  <Badge tone={on ? "accent" : "default"}>{on ? "已启用" : "已停用"}</Badge>
                )
              }
              actions={
                readOnly || id === "storage" || (org && selectable) ? undefined : (
                  <Switch
                    checked={on}
                    label={`启用 ${provider.name}`}
                    onChange={(next) => {
                      setEnabled((values) => ({ ...values, [provider.extension]: next }));
                    }}
                  />
                )
              }
            >
              {selectable && on && !isDefault ? (
                <Stack direction="row">
                  <Button
                    density="dense"
                    variant="ghost"
                    onClick={() => setSelected(provider.extension)}
                  >
                    设为默认
                  </Button>
                </Stack>
              ) : null}
              {id === "models" && provider.extension === "openai" && on ? (
                <KeyValue
                  rows={[
                    { k: "GPT-5.2", v: <Badge tone="accent">已启用</Badge> },
                    {
                      k: "GPT-5 mini",
                      v: <Switch checked={model} onChange={setModel} label="启用 GPT-5 mini" />,
                    },
                  ]}
                />
              ) : null}
            </ItemListItem>
          );
        })}
      </ItemList>
    </FormSection>
  );
}

function SyncSection({ org = false }: { org?: boolean }) {
  const [queued, setQueued] = useState(false);
  return (
    <FormSection id="sync" title={org ? "通讯录同步" : "各组织的同步状态"}>
      <ItemList label="通讯录同步">
        <ItemListItem
          title={org ? "飞书通讯录" : "产品研发"}
          meta="12-08 09:30 · 已同步 126 位成员"
          marks={<Badge tone="accent">成功</Badge>}
          actions={
            org ? (
              <Button density="dense" disabled={queued} onClick={() => setQueued(true)}>
                {queued ? "已提交" : "立即同步"}
              </Button>
            ) : undefined
          }
          {...(org ? {} : { href: proto("org-directory") })}
        />
        {org ? null : (
          <ItemListItem
            title="运营中心"
            meta="12-08 09:31 · 目录凭据已失效"
            marks={<Badge tone="warn">同步失败</Badge>}
            href={proto("org-directory")}
          />
        )}
      </ItemList>
    </FormSection>
  );
}

function webTabs(org: boolean) {
  return [
    { id: "web-tools", label: "网页搜索", href: proto(org ? "org" : "web-tools") },
    { id: "web-fetch", label: "网页读取", href: proto(org ? "org-web-fetch" : "web-fetch") },
  ];
}

function CapabilityPage({ id }: { id: CapabilityId }) {
  const capability = PROVIDER_FIXTURES[id];
  if (id === "push" || id === "storage")
    return (
      <DetailPage header={platformHead(capability.title, capability.description)}>
        <ProviderSection id={id} />
      </DetailPage>
    );
  const web = id === "web-tools" || id === "web-fetch";
  return (
    <SettingsPage
      header={{
        ...platformHead("能力", capability.description),
        ...(web ? { tabs: webTabs(false), activeTab: id } : {}),
      }}
      nav={platformCapabilityNav}
      activeNav={id === "web-fetch" ? "web-tools" : id}
    >
      <ProviderSection key={id} id={id} />
      {id === "directory" ? <SyncSection /> : null}
      {id === "login" ? (
        <FormSection id="builtin-login" title="内置登录方式">
          <KeyValue rows={[{ k: "账号与密码", v: "由部署登录策略管理" }]} />
        </FormSection>
      ) : null}
    </SettingsPage>
  );
}

function OrgDirectory() {
  return (
    <DetailPage
      header={{
        title: "成员",
        path: [{ label: "功能", href: proto("org") }, { label: "组织" }, { label: "成员" }],
        tabs: [
          { id: "members", label: "成员", href: fixture("org-members") },
          { id: "directory", label: "通讯录同步", href: proto("org-directory") },
        ],
        activeTab: "directory",
      }}
    >
      <SyncSection org />
    </DetailPage>
  );
}

function OrgCapability({ id, member = false }: { id: CapabilityId; member?: boolean }) {
  const web = id === "web-tools" || id === "web-fetch";
  const description = web
    ? "从平台提供的服务中选择本组织的默认提供方。"
    : id === "channels"
      ? "查看本组织已接入的消息渠道。"
      : PROVIDER_FIXTURES[id].description;
  const nav = [...orgFeatureNav(member), ...orgCapabilityNav(member)];
  return (
    <SettingsPage
      header={{
        title: "能力",
        description,
        path: [{ label: "功能", href: proto(member ? "member" : "org-market") }, { label: "能力" }],
        ...(web ? { tabs: webTabs(true), activeTab: id } : {}),
      }}
      nav={nav}
      activeNav={id === "web-fetch" ? "web-tools" : id}
    >
      {id === "channels" ? (
        <FormSection id="connections" title={member ? "我的渠道连接" : "本组织的渠道连接"}>
          <ItemList label="渠道连接">
            <ItemListItem
              title="研发支持"
              meta="飞书 · 研发支持智能体"
              marks={<Badge tone="accent">已连接</Badge>}
            />
            {!member ? (
              <ItemListItem
                title="产品反馈"
                meta="Webhook · 产品反馈智能体"
                marks={<Badge tone="warn">待配置</Badge>}
              />
            ) : null}
          </ItemList>
        </FormSection>
      ) : (
        <ProviderSection key={id} id={id} org readOnly={member} />
      )}
    </SettingsPage>
  );
}

function UsagePage() {
  return (
    <DetailPage header={platformHead("用量", "查看平台汇总用量和计数来源。")}>
      <FormSection id="week" title="近 7 天">
        <KeyValue
          rows={[
            { k: "运行", v: "2,391" },
            { k: "模型输入", v: "8.7M token" },
            { k: "模型输出", v: "1.4M token" },
          ]}
        />
      </FormSection>
      <FormSection id="sources" title="计数来源">
        <ItemList label="计数来源">
          <ItemListItem
            title="模型用量"
            meta="运行记录"
            marks={<Badge tone="accent">有读数</Badge>}
          />
          <ItemListItem title="扩展计数" meta="尚无扩展计数来源" />
        </ItemList>
      </FormSection>
    </DetailPage>
  );
}

function PlatformIndex() {
  return (
    <DetailPage
      header={{
        title: "平台",
        path: [{ label: "平台" }],
        actions: [
          { variant: "default", label: "组织管理员", href: proto("org") },
          { variant: "default", label: "组织成员", href: proto("member") },
        ],
      }}
    >
      <Stack gap={16}>
        {adminGroups.map((group) => (
          <FormSection key={group.id} id={group.id} title={group.label}>
            <ItemList label={group.label}>
              {group.items.map((item) => (
                <ItemListItem key={item.id} title={item.label} href={item.href} />
              ))}
            </ItemList>
          </FormSection>
        ))}
      </Stack>
    </DetailPage>
  );
}

function PrototypeContent({ view }: { view: CapabilityPrototypeView }) {
  const params = useSearchParams();
  if (isCapability(view)) return <CapabilityPage id={view} />;
  switch (view) {
    case "nav":
      return <PlatformIndex />;
    case "extensions":
      return <ExtensionList />;
    case "extension":
      return <ExtensionDetail extension={params.get("extension")} />;
    case "marketplace":
    case "market-sources":
    case "org-market":
      return <Market sources={view === "market-sources"} org={view === "org-market"} />;
    case "org":
      return <OrgCapability id="web-tools" />;
    case "org-web-fetch":
      return <OrgCapability id="web-fetch" />;
    case "org-context":
      return <OrgCapability id="context" />;
    case "org-models":
      return <OrgCapability id="models" />;
    case "org-previews":
      return <OrgCapability id="previews" />;
    case "member-previews":
      return <OrgCapability id="previews" member />;
    case "org-triggers":
      return <OrgCapability id="triggers" />;
    case "org-channels":
      return <OrgCapability id="channels" />;
    case "org-directory":
      return <OrgDirectory />;
    case "org-extensions":
    case "member-extensions":
      return <ExtensionList org member={view === "member-extensions"} />;
    case "member":
    case "member-channels":
      return <OrgCapability id="channels" member />;
    case "usage":
      return <UsagePage />;
    case "hub":
      return <CapabilityPage id="web-tools" />;
  }
}

export function CapabilityPrototypeCatalog({ view }: { view: CapabilityPrototypeView }) {
  const member = view.startsWith("member");
  const org = view.startsWith("org") || member;
  const activeNav =
    isCapability(view) && view !== "push" && view !== "storage"
      ? "hub"
      : view === "market-sources"
        ? "marketplace"
        : view === "extension"
          ? "extensions"
          : view;
  const { onOpenCommands: _, ...base } = sidebarProps(
    { active: org ? "personalize" : activeNav, level: member ? "guest" : "superAdmin" },
    (id) => (id === "admin" ? proto("extensions") : "#"),
  );
  const context: SidebarContext =
    org && base.context.kind === "work"
      ? {
          ...base.context,
          org: base.context.org
            ? { ...base.context.org, settingsHref: proto("org-directory") }
            : null,
          primary: [
            navItem("agents", "智能体", "agent", fixture("member-agents")),
            navItem("automations", "自动化", "clock", fixture("member-automations")),
            navItem("personalize", "功能", "sliders", proto(member ? "member" : "org")),
          ],
        }
      : {
          kind: "admin",
          back: { href: proto("org"), slug: "product" },
          groups: adminGroups,
        };
  return (
    <AppShell sidebar={{ ...base, context }} commands={COMMANDS} pathname={proto(view)}>
      <PageLevelContext.Provider value={view === "extension" ? "deeper" : "first"}>
        <PrototypeContent view={view} />
      </PageLevelContext.Provider>
    </AppShell>
  );
}
