"use client";

import {
  AppShell,
  Callout,
  CellTitle,
  type Column,
  DataTable,
  type DrawerNavData,
  Field,
  FormSection,
  Input,
  type MenuItem,
  NavDrawer,
  PageLevelContext,
  RadioGroup,
  Segmented,
  SettingsPage,
  type SidebarNavItem,
  type SidebarProps,
  Stack,
  StatusMark,
  Text,
  TextLink,
} from "@capybara-hq/design";
import { EXTENSION_PAGES_FIXTURE, ORG_SWITCHER_FIXTURE } from "@capybara-hq/design/fixtures";
import { type ComponentProps, useEffect, useState } from "react";
import { COMMANDS } from "./fixtures";
import { sidebarProps } from "./shell-fixture";

/**
 * `/dev/ui/pages/proto-nav-<view>?role=admin|member|guest`: the prototype of acceptance item #54
 * (design `docs/superpowers/specs/2026-12-05-workspace-nav-personalize-design.md`): the workspace
 * sidebar with Personalize (Skills, Connectors, Channels, Plugins under one sub-nav, laid out like the
 * org settings) and the org settings' gear beside the org switcher, drawn only from
 * `@capybara-hq/design` with fake data.
 *
 * - `skills` / `connectors` / `channels` / `plugins`: the four Personalize pages.
 * - `more`: the skills page with the More flyout open.
 * - `settings`: the org settings, opened from the gear.
 * - `drawer`: the compact drawer (open), its second level showing Personalize's entries.
 *
 * Not a shipped page: no kernel, no queries, no visual spec.
 */
export type NavPrototypeView =
  | "skills"
  | "connectors"
  | "channels"
  | "plugins"
  | "more"
  | "settings"
  | "drawer";

type Role = "admin" | "member" | "guest";
type Sub = "skills" | "connectors" | "channels" | "plugins";

type SettingsNavGroup = ComponentProps<typeof SettingsPage>["nav"][number];

const noop = () => {};
const BASE = "/dev/ui/pages/proto-nav-";
const ROLE_LABEL: Record<Role, string> = { admin: "管理员", member: "成员", guest: "访客" };

/** The role in the URL (`?role=`), read after hydration; admin by default. */
function useRole(): [Role, (r: Role) => void] {
  const [role, setRole] = useState<Role>("admin");
  useEffect(() => {
    const r = new URLSearchParams(window.location.search).get("role");
    if (r === "member" || r === "guest" || r === "admin") setRole(r);
  }, []);
  const change = (r: Role) => {
    setRole(r);
    const url = new URL(window.location.href);
    url.searchParams.set("role", r);
    window.history.replaceState(null, "", url);
  };
  return [role, change];
}

const hrefOf = (view: string, role: Role) => `${BASE}${view}?role=${role}`;

/** Which Personalize pages a role sees (spec §3): guests only connectors. */
function subsOf(role: Role): Sub[] {
  return role === "guest" ? ["connectors"] : ["skills", "connectors", "channels", "plugins"];
}

const SUB_LABEL: Record<Sub, string> = {
  skills: "技能",
  connectors: "连接器",
  channels: "渠道",
  plugins: "插件",
};

// ---------- the sidebar ----------

/**
 * The work context of the new layout: New conversation · Agents · Automations · Personalize · the
 * org's primary plugin pages · More (the org's other plugin pages, a separator, Files, Devices,
 * Evals & runs); the gear after the org switcher opens the org settings (members included,
 * read-only there; guests have none).
 */
function sidebarOf(
  role: Role,
  active: string,
  moreOpen: boolean,
): Omit<SidebarProps, "onOpenCommands"> {
  const { onOpenCommands: _, ...base } = sidebarProps(
    { active, level: role === "guest" ? "guest" : "superAdmin", ...(moreOpen ? { moreOpen } : {}) },
    () => "#",
  );
  const item = (id: string, label: string, icon: SidebarNavItem["icon"], href = "#") => ({
    id,
    label,
    icon,
    href,
  });
  const primary: SidebarNavItem[] = [
    item("agents", "智能体", "agent"),
    ...(role === "guest" ? [] : [item("automations", "自动化", "clock")]),
    item(
      "personalize",
      "个性化",
      "sliders",
      hrefOf(role === "guest" ? "connectors" : "skills", role),
    ),
  ];
  const more: SidebarNavItem[] = [
    ...(role === "guest" ? [] : [item("files", "文件", "file")]),
    item("devices", "设备", "cpu"),
    ...(role === "admin" ? [item("evals", "评测与运行", "evals")] : []),
  ];
  const [first, ...rest] = EXTENSION_PAGES_FIXTURE;
  return {
    ...base,
    context: {
      kind: "work",
      org: {
        ...ORG_SWITCHER_FIXTURE,
        menu: [
          { label: "示例组织", onSelect: noop },
          { label: "Acme", onSelect: noop },
        ],
        ...(role === "guest" ? {} : { settingsHref: hrefOf("settings", role) }),
      },
      primary,
      more,
      // one org page in the primary list, the rest first in More (the existing NAV_PRIMARY_MAX rule)
      ...(first ? { primaryExtensions: [item(`ext:${first.id}`, first.label, "extension")] } : {}),
      moreExtensions: rest.map((x) => item(`ext:${x.id}`, x.label, "extension")),
      inbox: { href: "#", count: 3 },
    },
    activeNav: active,
  };
}

// ---------- shared pieces ----------

/** The prototype's role switch: a quiet note above the page's content. */
function RoleNote({
  role,
  onRole,
  note,
}: {
  role: Role;
  onRole(r: Role): void;
  note?: string | undefined;
}) {
  return (
    <Callout tone="info">
      <Stack direction="row" gap={12} align="center" wrap>
        <Text variant="small">原型 · 以此角色查看</Text>
        <Segmented
          label="角色"
          density="dense"
          value={role}
          onChange={(v) => onRole(v as Role)}
          options={(["admin", "member", "guest"] as const).map((r) => ({
            value: r,
            label: ROLE_LABEL[r],
          }))}
        />
        {note ? (
          <Text variant="small" tone="muted">
            {note}
          </Text>
        ) : null}
      </Stack>
    </Callout>
  );
}

function personalizeNav(role: Role): SettingsNavGroup[] {
  return [
    {
      group: "个性化",
      items: subsOf(role).map((s) => ({ id: s, label: SUB_LABEL[s], href: hrefOf(s, role) })),
    },
  ];
}

// ---------- the four pages ----------

type Skill = { id: string; name: string; desc: string; source: string; used: number };
const SKILLS: Skill[] = [
  { id: "pdf", name: "pdf", desc: "读取、填写和生成 PDF", source: "平台 · skills-core", used: 6 },
  { id: "xlsx", name: "xlsx", desc: "电子表格的读写与公式", source: "平台 · skills-core", used: 4 },
  { id: "brand", name: "brand-voice", desc: "按品牌语气改写文案", source: "本组织", used: 2 },
  { id: "weekly", name: "weekly-report", desc: "从工单生成周报", source: "本组织", used: 1 },
];

type Connector = {
  id: string;
  name: string;
  kind: string;
  state: "ok" | "needs" | "mine";
  agents: number;
};
const CONNECTORS: Connector[] = [
  { id: "github", name: "GitHub", kind: "MCP", state: "ok", agents: 3 },
  { id: "notion", name: "Notion", kind: "MCP", state: "mine", agents: 2 },
  { id: "jira", name: "Jira", kind: "OpenAPI", state: "needs", agents: 0 },
  { id: "linear", name: "Linear", kind: "MCP", state: "ok", agents: 1 },
];

type Channel = {
  id: string;
  name: string;
  platform: string;
  agent: string;
  owner: string;
  mine: boolean;
  state: "ok" | "failed";
};
const CHANNELS: Channel[] = [
  {
    id: "slack-support",
    name: "客服机器人",
    platform: "Slack",
    agent: "客服助手",
    owner: "组织",
    mine: false,
    state: "ok",
  },
  {
    id: "lark-me",
    name: "我的飞书助手",
    platform: "飞书",
    agent: "Stella",
    owner: "我",
    mine: true,
    state: "ok",
  },
  {
    id: "tg-ops",
    name: "运维值班",
    platform: "Telegram",
    agent: "运维助手",
    owner: "张三",
    mine: false,
    state: "failed",
  },
];

type Plugin = { id: string; name: string; version: string; parts: string; on: boolean };
const PLUGINS: Plugin[] = [
  { id: "slack", name: "Slack", version: "0.1.0-rc.21", parts: "渠道 · 登录 · 通讯录", on: true },
  { id: "github", name: "GitHub", version: "0.1.0-rc.6", parts: "连接器 · 技能 ×2", on: true },
  { id: "memory", name: "记忆", version: "0.1.0-rc.4", parts: "扩展 · 技能", on: true },
  { id: "collab", name: "协作", version: "0.1.0-rc.3", parts: "扩展 · 页面", on: false },
];

function SkillsTable({ role }: { role: Role }) {
  const columns: Column<Skill>[] = [
    {
      key: "name",
      header: "技能",
      compact: "title",
      cell: (r) => <CellTitle title={r.name} description={r.desc} />,
    },
    { key: "source", header: "来源", compact: "subtitle", tone: "muted", cell: (r) => r.source },
    {
      key: "used",
      header: "智能体",
      compact: "trailing",
      tone: "muted",
      fit: true,
      cell: (r) => `${r.used} 个`,
    },
  ];
  const menu = (_: Skill): MenuItem[] =>
    role === "admin"
      ? [
          { label: "上传新版本", onSelect: noop },
          { label: "删除", danger: true, onSelect: noop },
        ]
      : [];
  return (
    <DataTable
      label="技能"
      columns={columns}
      rows={SKILLS}
      rowKey={(r) => r.id}
      rowLabel={(r) => r.name}
      {...(role === "admin" ? { rowMenu: menu } : {})}
    />
  );
}

function ConnectorsTable({ role }: { role: Role }) {
  const columns: Column<Connector>[] = [
    {
      key: "name",
      header: "连接器",
      compact: "title",
      cell: (r) => <CellTitle title={r.name} trailing={r.kind} />,
    },
    {
      key: "state",
      header: "状态",
      compact: "subtitle",
      cell: (r) =>
        r.state === "ok" ? (
          <StatusMark status="success" label="可用" />
        ) : r.state === "mine" ? (
          <StatusMark status="waiting" label="需要连接你的账号" />
        ) : (
          <StatusMark status="queued" label={role === "admin" ? "待配置" : "等管理员配置"} />
        ),
    },
    {
      key: "agents",
      header: "智能体",
      compact: "trailing",
      tone: "muted",
      fit: true,
      cell: (r) => `${r.agents} 个`,
    },
  ];
  return (
    <DataTable
      label="连接器"
      columns={columns}
      rows={CONNECTORS}
      rowKey={(r) => r.id}
      rowLabel={(r) => r.name}
      onOpen={noop}
    />
  );
}

function ChannelsTable({ role }: { role: Role }) {
  const columns: Column<Channel>[] = [
    {
      key: "name",
      header: "渠道连接",
      compact: "title",
      cell: (r) => <CellTitle title={r.name} trailing={r.platform} />,
    },
    { key: "agent", header: "智能体", compact: "subtitle", cell: (r) => r.agent },
    { key: "owner", header: "接入人", compact: "meta", tone: "muted", cell: (r) => r.owner },
    {
      key: "state",
      header: "状态",
      compact: "trailing",
      fit: true,
      cell: (r) =>
        r.state === "ok" ? (
          <StatusMark status="success" label="已连接" />
        ) : (
          <StatusMark status="failed" label="连接失败" />
        ),
    },
  ];
  // a member edits and removes only the connections they made; an admin every one
  const menu = (r: Channel): MenuItem[] =>
    role === "admin" || r.mine
      ? [
          { label: "编辑", onSelect: noop },
          { label: "删除", danger: true, onSelect: noop },
        ]
      : [];
  return (
    <DataTable
      label="渠道"
      columns={columns}
      rows={CHANNELS}
      rowKey={(r) => r.id}
      rowLabel={(r) => r.name}
      rowMenu={menu}
    />
  );
}

function PluginsTable({ role }: { role: Role }) {
  const columns: Column<Plugin>[] = [
    {
      key: "name",
      header: "插件",
      compact: "title",
      cell: (r) => <CellTitle title={r.name} trailing={r.version} />,
    },
    { key: "parts", header: "包含", compact: "subtitle", tone: "muted", cell: (r) => r.parts },
    {
      key: "on",
      header: "本组织",
      compact: "trailing",
      fit: true,
      cell: (r) =>
        r.on ? (
          <StatusMark status="success" label="已开启" />
        ) : (
          <StatusMark status="cancelled" label="已关闭" />
        ),
    },
  ];
  const menu = (r: Plugin): MenuItem[] =>
    role === "admin" ? [{ label: r.on ? "关闭" : "开启", onSelect: noop }] : [];
  return (
    <DataTable
      label="插件"
      columns={columns}
      rows={PLUGINS}
      rowKey={(r) => r.id}
      rowLabel={(r) => r.name}
      onOpen={noop}
      {...(role === "admin" ? { rowMenu: menu } : {})}
    />
  );
}

const PAGE: Record<
  Sub,
  {
    title: string;
    description: (role: Role) => string;
    action?: (role: Role) => string | null;
    note: (role: Role) => string | undefined;
  }
> = {
  skills: {
    title: "技能",
    description: () => "智能体按需加载的说明和脚本。给智能体选技能在智能体页。",
    action: (role) => (role === "admin" ? "上传技能" : null),
    note: (role) => (role === "member" ? "成员：只读，给自己的智能体选用" : undefined),
  },
  connectors: {
    title: "连接器",
    description: () => "智能体能调用的外部服务。需要你账号的连接器，在这里连接你自己的账号。",
    action: (role) => (role === "admin" ? "添加连接器" : null),
    note: (role) =>
      role === "guest"
        ? "访客：个性化里只有连接器"
        : role === "member"
          ? "成员：连接自己的账号"
          : undefined,
  },
  channels: {
    title: "渠道",
    description: (role) =>
      role === "admin"
        ? "把智能体接到 Slack、飞书、Telegram 等 IM。你能看到并管理本组织的全部渠道连接。"
        : "把你的智能体接到 Slack、飞书、Telegram 等 IM。你能看到本组织的渠道连接，只能改你接入的。",
    action: () => "接入渠道",
    note: (role) =>
      role === "member" ? "成员：可接入自己智能体的渠道（推荐方案 A，见设计文档 §4.1）" : undefined,
  },
  plugins: {
    title: "插件",
    description: (role) =>
      role === "admin"
        ? "本组织开启的插件和它们带来的技能、连接器、渠道与扩展。"
        : "本组织开启的插件和它们带来的内容。开关和配置由管理员处理。",
    action: (role) => (role === "admin" ? "上传插件" : null),
    note: (role) => (role === "member" ? "成员：只读，不显示配置和密钥" : undefined),
  },
};

function PersonalizePage({ sub, role, onRole }: { sub: Sub; role: Role; onRole(r: Role): void }) {
  // a guest who opens another page of Personalize lands on connectors (the only one they see)
  const shown: Sub = subsOf(role).includes(sub) ? sub : "connectors";
  const page = PAGE[shown];
  const action = page.action?.(role) ?? null;
  return (
    <SettingsPage
      header={{
        path: [{ label: "Capybara", href: "#" }, { label: "个性化" }, { label: page.title }],
        title: "个性化",
        description: page.description(role),
        ...(action !== null
          ? { actions: [{ label: action, variant: "primary" as const, onSelect: noop }] }
          : {}),
      }}
      nav={personalizeNav(role)}
      activeNav={shown}
    >
      <Stack gap={16}>
        <RoleNote role={role} onRole={onRole} note={page.note(role)} />
        {shown === "skills" ? (
          <SkillsTable role={role} />
        ) : shown === "connectors" ? (
          <ConnectorsTable role={role} />
        ) : shown === "channels" ? (
          <ChannelsTable role={role} />
        ) : (
          <PluginsTable role={role} />
        )}
      </Stack>
    </SettingsPage>
  );
}

// ---------- the org settings (from the gear) ----------

function OrgSettingsPage({ role, onRole }: { role: Role; onRole(r: Role): void }) {
  const admin = role === "admin";
  const [search, setSearch] = useState("on");
  const nav: SettingsNavGroup[] = [
    {
      group: "组织",
      items: [
        { id: "organization", label: "通用", href: "#" },
        { id: "appearance", label: "外观", href: "#" },
        ...(admin ? [{ id: "navigation", label: "导航", href: "#" }] : []),
        { id: "members", label: "成员", href: "#" },
        ...(admin
          ? [
              { id: "models", label: "模型", href: "#" },
              { id: "tokens", label: "服务令牌", href: "#" },
              { id: "shares", label: "分享", href: "#" },
              { id: "audit", label: "审计日志", href: "#" },
            ]
          : []),
      ],
    },
    {
      group: "能力",
      items: [
        { id: "sandbox", label: "沙箱", href: "#" },
        ...(admin
          ? [
              { id: "security", label: "安全", href: "#" },
              { id: "automations", label: "自动化", href: "#" },
            ]
          : []),
      ],
    },
  ];
  return (
    <SettingsPage
      header={{
        path: [{ label: "Capybara", href: "#" }, { label: "组织设置" }, { label: "通用" }],
        title: "组织设置",
      }}
      nav={nav}
      activeNav="organization"
      {...(admin
        ? {
            actionRow: {
              unsaved: 0,
              cancel: { label: "取消", onSelect: noop },
              primary: { label: "保存", onSelect: noop, disabled: true },
            },
          }
        : {})}
    >
      <Stack gap={16}>
        <RoleNote
          role={role}
          onRole={onRole}
          note={
            role === "guest"
              ? "访客没有齿轮，也打不开组织设置"
              : role === "member"
                ? "成员：齿轮可见，这里只读（和现在一致）"
                : "侧栏组织名后的齿轮打开这里"
          }
        />
        <FormSection
          id="tool-search"
          title="工具搜索"
          description="智能体可用的工具很多时，只给模型一份工具目录，用到时再取定义。"
        >
          <RadioGroup
            label="工具搜索"
            value={search}
            onChange={setSearch}
            disabled={!admin}
            options={[
              { value: "on", label: "开启", description: "工具超过阈值时改用目录 + ToolSearch。" },
              { value: "off", label: "关闭", description: "总是把全部工具定义发给模型。" },
            ]}
          />
        </FormSection>
        <FormSection id="im-locale" title="IM 语言" description="机器人在 IM 中发送的固定话术。">
          <Field label="IM 语言">
            <Input value="English" onChange={noop} disabled={!admin} />
          </Field>
        </FormSection>
      </Stack>
    </SettingsPage>
  );
}

// ---------- the compact drawer ----------

/**
 * The compact drawer (spec §5, recommended option): the sections stay; Personalize is a row on the first
 * level after them (where the org's primary pages already stand), opening the Personalize page whose
 * sub-nav is the compact scrolling row; More keeps Files, Devices and the org's other pages. The
 * org settings stay desktop-only on touch (mobile layout spec §15, decision 4).
 */
function drawerOf(role: Role): DrawerNavData {
  const row = (id: string, label: string, icon: DrawerNavData["more"][number]["icon"]) => ({
    id,
    label,
    href: "#",
    icon,
  });
  return {
    sections: [
      { id: "inbox", label: "收件箱", href: "#", icon: "inbox", badge: { count: 3 } },
      { id: "agents", label: "智能体", href: "#", icon: "agent" },
      ...(role === "guest"
        ? []
        : [{ id: "automations" as const, label: "自动化", href: "#", icon: "clock" as const }]),
    ],
    primaryExtensions: [
      {
        ...row("personalize", "个性化", "sliders"),
        href: hrefOf(role === "guest" ? "connectors" : "skills", role),
      },
      ...EXTENSION_PAGES_FIXTURE.slice(0, 1).map((x) => row(`ext:${x.id}`, x.label, "extension")),
    ],
    more: [
      ...(role === "guest" ? [] : [row("files", "文件", "file")]),
      row("devices", "设备", "cpu"),
      ...EXTENSION_PAGES_FIXTURE.slice(1).map((x) => row(`ext:${x.id}`, x.label, "extension")),
    ],
    moreLabel: role === "guest" ? "设备…" : "文件、设备…",
    recent: { state: "ready", items: [], onRetry: noop },
    allConversations: { label: "全部", href: "#" },
    newConversation: { label: "新会话", href: "#" },
    account: {
      name: "林小满",
      orgName: ORG_SWITCHER_FIXTURE.name,
      menu: [],
    } as unknown as DrawerNavData["account"],
  };
}

function DrawerView({ role, onRole }: { role: Role; onRole(r: Role): void }) {
  return (
    <>
      <Stack gap={16}>
        <RoleNote
          role={role}
          onRole={onRole}
          note="窄屏抽屉：个性化在第一层，更多里是文件、设备和插件页"
        />
        <Text tone="muted">
          抽屉在下方打开。<TextLink href={hrefOf("skills", role)}>回到个性化</TextLink>
        </Text>
      </Stack>
      <NavDrawer open onOpenChange={noop} data={drawerOf(role)} />
    </>
  );
}

// ---------- shell ----------

export function NavPrototypeCatalog({ view }: { view: NavPrototypeView }) {
  const [role, setRole] = useRole();
  const sub: Sub = view === "more" || view === "settings" || view === "drawer" ? "skills" : view;
  const active = view === "settings" ? "settings" : "personalize";
  const sidebar = sidebarOf(role, active, view === "more");
  return (
    <AppShell sidebar={sidebar} commands={COMMANDS}>
      <PageLevelContext.Provider value="deeper">
        {view === "settings" ? (
          <OrgSettingsPage role={role} onRole={setRole} />
        ) : view === "drawer" ? (
          <DrawerView role={role} onRole={setRole} />
        ) : (
          <PersonalizePage sub={sub} role={role} onRole={setRole} />
        )}
      </PageLevelContext.Provider>
    </AppShell>
  );
}
