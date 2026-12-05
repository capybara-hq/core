"use client";

import {
  AppShell,
  Button,
  Callout,
  CardGrid,
  CellTitle,
  type Column,
  DataTable,
  Dialog,
  type DrawerNavData,
  Field,
  FilePicker,
  FormSection,
  Input,
  NavDrawer,
  ObjectCard,
  PageLevelContext,
  RadioGroup,
  Segmented,
  Select,
  SettingsPage,
  type SidebarNavItem,
  type SidebarProps,
  Stack,
  Text,
  TextLink,
} from "@capybara-hq/design";
import { EXTENSION_PAGES_FIXTURE, ORG_SWITCHER_FIXTURE } from "@capybara-hq/design/fixtures";
import { type ComponentProps, useEffect, useState } from "react";
import { ChannelCard } from "../../components/ChannelCard";
import type { ChannelConnection } from "../../lib/channels";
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

// ---------- the four pages: as they are today ----------

/**
 * Each sub-page keeps its page's layout and content (`apps/web/src/app/(app)/{skills,connectors,
 * channels,plugins}/view.tsx`): skills, connectors and channels as their `ObjectCard` /
 * `ChannelCard` grids, plugins as its table with the Installed / Marketplace tabs, its search and the
 * deployment extensions block (spec §3). Only the sub-nav beside them is new.
 */

type Skill = {
  id: string;
  name: string;
  description: string;
  owner: "org" | "platform";
  plugin: string | null;
  version: string;
  updatedAt?: string;
  on: boolean;
};
const SKILLS: Skill[] = [
  {
    id: "pdf",
    name: "pdf",
    description: "读取、填写和生成 PDF：表单字段、合并拆分、提取文本与表格。",
    owner: "platform",
    plugin: "skills-core",
    version: "1.4.0",
    on: true,
  },
  {
    id: "xlsx",
    name: "xlsx",
    description: "电子表格的读写、公式与图表，保留原有格式。",
    owner: "platform",
    plugin: "skills-core",
    version: "1.2.1",
    on: true,
  },
  {
    id: "brand-voice",
    name: "brand-voice",
    description: "按品牌语气改写营销文案和公告。",
    owner: "org",
    plugin: null,
    version: "3",
    updatedAt: "2026-12-03 16:20",
    on: true,
  },
  {
    id: "frontend-design",
    name: "frontend-design",
    description: "做出有设计感的前端界面，避免千篇一律的模板风格。",
    owner: "platform",
    plugin: "design-skills",
    version: "0.3.0",
    on: false,
  },
];

function SkillCards({ role, plugin }: { role: Role; plugin: string }) {
  const admin = role === "admin";
  const shown = SKILLS.filter((s) => plugin === "all" || (s.plugin ?? "self") === plugin);
  return (
    <CardGrid label="技能">
      {shown.map((s) => {
        const chips = [{ label: s.owner === "org" ? "本组织" : "平台" }];
        const meta = [
          s.plugin === null ? "本组织上传" : `来自 ${s.plugin}`,
          `版本 ${s.version}`,
          ...(s.updatedAt !== undefined ? [s.updatedAt] : []),
        ];
        if (!s.on) {
          // a platform skill that is off here: admins switch it on, members don't see off items
          return admin ? (
            <ObjectCard
              key={s.id}
              avatar={{ image: null }}
              title={s.name}
              mono
              chips={chips}
              description={s.description}
              meta={meta}
              state={{ label: "已关闭", tone: "muted" }}
              primary={{ label: "开启", onSelect: noop }}
            />
          ) : null;
        }
        return (
          <ObjectCard
            key={s.id}
            avatar={{ image: null }}
            title={s.name}
            href="#"
            mono
            chips={chips}
            description={s.description}
            meta={meta}
            state={{ label: "已开启", tone: "ok" }}
            {...(admin && s.owner === "platform"
              ? { menu: [{ label: "在本组织关闭", danger: true, onSelect: noop }] }
              : {})}
          />
        );
      })}
    </CardGrid>
  );
}

/** The skills page's upload, in its Dialog as on `/skills` (admins). */
function SkillUploadDialog({ open, onClose }: { open: boolean; onClose(): void }) {
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => (o ? null : onClose())}
      title="上传技能"
      size={640}
      footer={<Button onClick={onClose}>关闭</Button>}
    >
      <Stack gap={12}>
        <Stack gap={8}>
          <Text variant="small" tone="muted">
            一个 .zip，根目录或唯一的子目录里有 SKILL.md。
          </Text>
          <Text variant="small" tone="muted">
            最大 20 MB，解压后最多 500 个文件。
          </Text>
        </Stack>
        <FilePicker
          label="选择 .zip"
          hint="或把文件拖到这里"
          dropLabel="松开以上传"
          accept=".zip,application/zip"
          onFiles={noop}
        />
      </Stack>
    </Dialog>
  );
}

type Connector = {
  id: string;
  name: string;
  slug: string;
  description: string;
  auth: string;
  state: "active" | "needsConfig" | "connect" | "connected" | "off";
};
const CONNECTORS: Connector[] = [
  {
    id: "github",
    name: "GitHub",
    slug: "github",
    description: "仓库、议题和拉取请求。",
    auth: "OAuth（每人）",
    state: "connected",
  },
  {
    id: "notion",
    name: "Notion",
    slug: "notion",
    description: "读写 Notion 页面和数据库。",
    auth: "OAuth（每人）",
    state: "connect",
  },
  {
    id: "jira",
    name: "Jira",
    slug: "jira",
    description: "Atlassian Jira 的议题与看板。",
    auth: "API 令牌（组织）",
    state: "needsConfig",
  },
  {
    id: "linear",
    name: "Linear",
    slug: "linear",
    description: "Linear 的议题与项目。",
    auth: "OAuth（每人）",
    state: "off",
  },
  {
    id: "search",
    name: "网页搜索",
    slug: "web-search",
    description: "公开网页搜索。",
    auth: "无需凭据",
    state: "active",
  },
];

function ConnectorCards({ role, tab }: { role: Role; tab: "all" | "disabled" }) {
  const manage = role === "admin";
  // all: everything but the disabled ones, which the admin's Disabled tab lists
  const shown = CONNECTORS.filter((c) =>
    tab === "disabled" ? c.state === "off" : c.state !== "off",
  );
  return (
    <CardGrid label="连接器">
      {shown.map((c) => {
        const base = {
          avatar: { image: null },
          title: c.name,
          description: c.description,
          href: "#",
          meta: [c.auth, c.slug],
          ...(manage
            ? {
                menu: [
                  { label: "凭据", onSelect: noop },
                  { label: "删除", danger: true, onSelect: noop },
                ],
              }
            : {}),
        };
        if (c.state === "needsConfig") {
          return manage ? (
            <ObjectCard
              key={c.id}
              {...base}
              state={{ label: "待配置", tone: "warn" }}
              primary={{ label: "配置", onSelect: noop }}
            />
          ) : (
            <ObjectCard key={c.id} {...base} state={{ label: "等管理员配置", tone: "warn" }} />
          );
        }
        if (c.state === "connect") {
          return (
            <ObjectCard
              key={c.id}
              {...base}
              state={{ label: "未连接你的账号", tone: "warn" }}
              primary={{ label: "连接", onSelect: noop }}
            />
          );
        }
        if (c.state === "connected") {
          return (
            <ObjectCard
              key={c.id}
              {...base}
              state={{ label: "已连接", tone: "ok" }}
              oneButton
              menu={[{ label: "断开连接", onSelect: noop }, ...(base.menu ?? [])]}
            />
          );
        }
        if (c.state === "off") {
          return <ObjectCard key={c.id} {...base} state={{ label: "已停用", tone: "muted" }} />;
        }
        return <ObjectCard key={c.id} {...base} state={{ label: "可用", tone: "ok" }} />;
      })}
    </CardGrid>
  );
}

const channel = (
  c: Pick<ChannelConnection, "id" | "name" | "plugin" | "status" | "lastError" | "unboundPolicy"> &
    Partial<ChannelConnection>,
): ChannelConnection =>
  ({
    orgId: "org",
    agentId: "agent",
    inboundMode: "long_connection",
    processDisplay: null,
    webhookSupported: false,
    webhookUrl: null,
    botUserId: null,
    tenantId: null,
    config: {},
    secrets: [],
    pluginIcon: null,
    ...c,
  }) as ChannelConnection;

/** The org's connections, with who made each (a member edits only their own). */
const CHANNELS: { c: ChannelConnection; agent: string; mine: boolean }[] = [
  {
    c: channel({
      id: "slack-support",
      name: "客服机器人",
      plugin: "slack",
      pluginDisplayName: { zh: "Slack", en: "Slack" },
      status: "active",
      lastError: null,
      unboundPolicy: "bind",
    }),
    agent: "客服助手",
    mine: false,
  },
  {
    c: channel({
      id: "lark-me",
      name: "我的飞书助手",
      plugin: "lark",
      pluginDisplayName: { zh: "飞书", en: "Lark" },
      status: "active",
      lastError: null,
      unboundPolicy: "bind",
    }),
    agent: "Stella",
    mine: true,
  },
  {
    c: channel({
      id: "tg-ops",
      name: "运维值班",
      plugin: "telegram",
      pluginDisplayName: { zh: "Telegram", en: "Telegram" },
      status: "error",
      lastError: "机器人令牌已失效：在 BotFather 重新生成后更新。",
      unboundPolicy: "anonymous",
    }),
    agent: "运维助手",
    mine: false,
  },
];

function ChannelCards({ role, tab }: { role: Role; tab: "all" | "error" }) {
  // an admin opens every connection; a member opens the ones they made, the rest are read-only
  return (
    <CardGrid label="渠道">
      {CHANNELS.filter(({ c }) => tab === "all" || c.status === "error").map(
        ({ c, agent, mine }) => (
          <ChannelCard key={c.id} channel={c} agent={agent} link={role === "admin" || mine} />
        ),
      )}
    </CardGrid>
  );
}

/** A plugin row of the real `/plugins` table (Package, Availability, Status). */
type Plugin = {
  id: string;
  name: string;
  brings: string;
  availability: string;
  status: { label: string; tone: "ok" | "warn" | "fail" | "muted"; link?: boolean };
};
const PLUGINS: Plugin[] = [
  {
    id: "slack",
    name: "Slack",
    brings: "渠道 · 登录 · 通讯录",
    availability: "全部组织",
    status: { label: "需要配置", tone: "warn", link: true },
  },
  {
    id: "memory",
    name: "记忆",
    brings: "扩展 · 技能",
    availability: "由组织选择",
    status: { label: "设置失败", tone: "fail", link: true },
  },
  {
    id: "github",
    name: "GitHub",
    brings: "连接器 · 技能 ×2",
    availability: "由组织选择",
    status: { label: "已启用", tone: "ok" },
  },
  {
    id: "skills-core",
    name: "Skills",
    brings: "技能 ×6",
    availability: "内置",
    status: { label: "始终启用", tone: "muted" },
  },
  {
    id: "collab",
    name: "协作",
    brings: "扩展 · 页面",
    availability: "本组织上传",
    status: { label: "已关闭", tone: "muted" },
  },
];

/** The plugins tab as on `/plugins`: the table, then the deployment extensions block. */
function PluginTable({ role, search }: { role: Role; search: string }) {
  const admin = role === "admin";
  const q = search.trim().toLowerCase();
  const rows = PLUGINS.filter((p) => admin || p.status.label !== "已关闭").filter(
    (p) => q === "" || p.name.toLowerCase().includes(q) || p.id.includes(q),
  );
  const columns: Column<Plugin>[] = [
    {
      key: "package",
      header: "插件包",
      width: 320,
      cell: (p) => <CellTitle title={p.name} initial={p.name.slice(0, 1)} description={p.brings} />,
    },
    { key: "availability", header: "可用范围", cell: (p) => p.availability },
    {
      key: "status",
      header: "状态",
      interactive: true,
      cell: (p) =>
        // its links (setup failed, needs configuration) go to the detail; members read the state
        p.status.link === true && admin ? (
          <TextLink href="#">{p.status.label}</TextLink>
        ) : (
          <Text tone={p.status.tone === "muted" ? "muted" : p.status.tone}>{p.status.label}</Text>
        ),
    },
  ];
  return (
    <Stack gap={24}>
      <DataTable<Plugin>
        label="插件"
        columns={columns}
        rows={rows}
        paging={{ page: 1, size: 20, total: rows.length, onPage: noop, onSize: noop }}
        rowKey={(p) => p.id}
        rowLabel={(p) => p.name}
        rowHeight="roomy"
        onOpen={noop}
        empty={{ title: "本组织还没有插件" }}
        {...(q !== ""
          ? { noResults: { description: `没有匹配「${search}」的插件`, onClear: noop } }
          : {})}
      />
      {admin && q === "" ? (
        <Stack gap={8}>
          <Text variant="h2" as="h2">
            部署扩展
          </Text>
          <Text variant="prose" tone="muted">
            部署直接提供、不属于单个插件的扩展：在启动配置中声明，或由多个插件提供。
          </Text>
          <DataTable<{ id: string; name: string }>
            label="部署扩展"
            columns={[
              {
                key: "package",
                header: "插件包",
                width: 320,
                cell: (r) => (
                  <CellTitle
                    title={r.name}
                    initial={r.name.slice(0, 1)}
                    description={`${r.id} · 0.1.0-rc.9`}
                    mono
                  />
                ),
              },
              { key: "availability", header: "可用范围", cell: () => "部署必需" },
              {
                key: "status",
                header: "状态",
                cell: () => <Text tone="muted">由部署设置管理</Text>,
              },
            ]}
            rows={[{ id: "object-store-s3", name: "对象存储" }]}
            rowKey={(r) => r.id}
            rowLabel={(r) => r.name}
            onOpen={noop}
          />
        </Stack>
      ) : null}
      {admin && q === "" ? (
        <Stack direction="row" gap={12} align="center" wrap>
          <Text variant="prose" tone="muted">
            扩展界面的替换、显示、隐藏和顺序在组织设置的外观页调整。
          </Text>
          <TextLink href="#">界面位置在 组织设置 → 外观</TextLink>
        </Stack>
      ) : null}
    </Stack>
  );
}

type MarketEntry = { id: string; name: string; source: string; version: string; summary: string };
const MARKET: MarketEntry[] = [
  {
    id: "notion",
    name: "Notion",
    source: "官方市场",
    version: "0.1.0-rc.3",
    summary: "Notion 连接器和写作技能。",
  },
  {
    id: "linear",
    name: "Linear",
    source: "官方市场",
    version: "0.1.0-rc.2",
    summary: "Linear 议题与项目的连接器。",
  },
  {
    id: "wecom",
    name: "企业微信",
    source: "官方市场",
    version: "0.1.0-rc.1",
    summary: "企业微信渠道和扫码登录。",
  },
];

/** The Marketplace tab as on `/plugins`: the entries as cards, each with Request install. */
function MarketCards() {
  return (
    <CardGrid label="市场">
      {MARKET.map((m) => (
        <ObjectCard
          key={m.id}
          avatar={{ image: null }}
          title={m.name}
          description={m.summary}
          meta={[m.source, m.version]}
          primary={{ label: "申请安装", onSelect: noop }}
        />
      ))}
    </CardGrid>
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
      role === "member" ? "成员：可接入自己智能体的渠道（设计文档 §4.1）" : undefined,
  },
  plugins: {
    title: "插件",
    description: (role) =>
      role === "admin"
        ? "平台提供给本组织的插件，和本组织申请到的。打开一个插件即可启用或停用它、配置它的扩展、查看它的组件。"
        : "本组织开启的插件和它们带来的内容。开关和配置由管理员处理。",
    action: (role) => (role === "admin" ? "上传插件包" : null),
    note: (role) => (role === "member" ? "成员：只读，不显示配置和密钥" : undefined),
  },
};

function PersonalizePage({ sub, role, onRole }: { sub: Sub; role: Role; onRole(r: Role): void }) {
  // a guest who opens another page of Personalize lands on connectors (the only one they see)
  const shown: Sub = subsOf(role).includes(sub) ? sub : "connectors";
  const page = PAGE[shown];
  const action = page.action?.(role) ?? null;
  const admin = role === "admin";
  const [uploading, setUploading] = useState(false);
  const [search, setSearch] = useState("");
  const [pluginTab, setPluginTab] = useState<"plugins" | "market">("plugins");
  const [connectorTab, setConnectorTab] = useState<"all" | "disabled">("all");
  const [channelTab, setChannelTab] = useState<"all" | "error">("all");
  const [skillPlugin, setSkillPlugin] = useState("all");
  const failing = CHANNELS.filter(({ c }) => c.status === "error").length;
  const disabled = CONNECTORS.filter((c) => c.state === "off").length;
  // Each page's own views, as on its page today, now in the content column (SettingsPage): the
  // plugins page's tabs with its search at the row's end; the connectors' All / Disabled and the
  // channels' All / Failing as section tabs; the skills' plugin filter in the filter row.
  const views =
    shown === "plugins"
      ? {
          ...(admin
            ? {
                tabs: [
                  {
                    id: "plugins",
                    label: "已安装",
                    count: PLUGINS.length,
                    onSelect: () => setPluginTab("plugins"),
                  },
                  {
                    id: "market",
                    label: "市场",
                    count: MARKET.length,
                    onSelect: () => setPluginTab("market"),
                  },
                ],
                activeTab: pluginTab,
              }
            : {}),
          // as on /plugins: the search filters the plugins tab; the market tab has none
          ...(admin && pluginTab === "market"
            ? {}
            : { search: { label: "搜索插件", value: search, onChange: setSearch } }),
        }
      : shown === "connectors" && admin && disabled > 0
        ? {
            tabs: [
              {
                id: "all",
                label: "全部",
                count: CONNECTORS.length - disabled,
                onSelect: () => setConnectorTab("all"),
              },
              {
                id: "disabled",
                label: "已停用",
                count: disabled,
                onSelect: () => setConnectorTab("disabled"),
              },
            ],
            activeTab: connectorTab,
          }
        : shown === "channels" && failing > 0
          ? {
              tabs: [
                {
                  id: "all",
                  label: "全部",
                  count: CHANNELS.length,
                  onSelect: () => setChannelTab("all"),
                },
                {
                  id: "error",
                  label: "出错",
                  count: failing,
                  onSelect: () => setChannelTab("error"),
                },
              ],
              activeTab: channelTab,
            }
          : {};
  return (
    <>
      <SettingsPage
        header={{
          // the sub-page's own head (its title, actions, tabs and search), as on its page today;
          // Personalize is the path segment and the sub-nav's group
          path: [
            { label: "Capybara", href: "#" },
            { label: "个性化", href: "#" },
            { label: page.title },
          ],
          title: page.title,
          description: page.description(role),
          ...(action !== null
            ? {
                actions: [
                  {
                    label: action,
                    variant: "primary" as const,
                    onSelect: shown === "skills" ? () => setUploading(true) : noop,
                  },
                ],
              }
            : {}),
          ...views,
        }}
        nav={personalizeNav(role)}
        activeNav={shown}
        {...(shown === "skills"
          ? {
              filters: (
                <Select
                  aria-label="插件"
                  value={skillPlugin}
                  onChange={(e) => setSkillPlugin(e.target.value)}
                  options={[
                    { value: "all", label: "全部插件" },
                    { value: "skills-core", label: "Skills" },
                    { value: "design-skills", label: "design-skills" },
                    { value: "self", label: "本组织上传" },
                  ]}
                />
              ),
              filterCount: skillPlugin === "all" ? 0 : 1,
            }
          : {})}
      >
        <Stack gap={16}>
          <RoleNote role={role} onRole={onRole} note={page.note(role)} />
          {shown === "skills" ? (
            <SkillCards role={role} plugin={skillPlugin} />
          ) : shown === "connectors" ? (
            <ConnectorCards role={role} tab={admin ? connectorTab : "all"} />
          ) : shown === "channels" ? (
            <ChannelCards role={role} tab={channelTab} />
          ) : admin && pluginTab === "market" ? (
            <MarketCards />
          ) : (
            <PluginTable role={role} search={search} />
          )}
        </Stack>
      </SettingsPage>
      <SkillUploadDialog open={uploading} onClose={() => setUploading(false)} />
    </>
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
 * The compact drawer (spec §5, decided 2026-12-05): the sections stay; Personalize is a row on the first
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
