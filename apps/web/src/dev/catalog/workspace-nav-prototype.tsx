"use client";

import {
  AppShell,
  Button,
  Callout,
  CardGrid,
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

// ---------- the four pages: the real pages' cards ----------

/**
 * The cards follow the real pages (`apps/web/src/app/(app)/{skills,connectors,channels}/view.tsx`):
 * the same `ObjectCard` fields and states in a `CardGrid`, the channel connections through the real
 * `ChannelCard`. Plugins, a DataTable today, becomes a grid of the same cards (spec §3).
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

function SkillCards({ role }: { role: Role }) {
  const admin = role === "admin";
  return (
    <CardGrid label="技能">
      {SKILLS.map((s) => {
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
    id: "search",
    name: "网页搜索",
    slug: "web-search",
    description: "公开网页搜索。",
    auth: "无需凭据",
    state: "active",
  },
];

function ConnectorCards({ role }: { role: Role }) {
  const manage = role === "admin";
  return (
    <CardGrid label="连接器">
      {CONNECTORS.map((c) => {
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

function ChannelCards({ role }: { role: Role }) {
  // an admin opens every connection; a member opens the ones they made, the rest are read-only
  return (
    <CardGrid label="渠道">
      {CHANNELS.map(({ c, agent, mine }) => (
        <ChannelCard key={c.id} channel={c} agent={agent} link={role === "admin" || mine} />
      ))}
    </CardGrid>
  );
}

type Plugin = {
  id: string;
  name: string;
  version: string;
  brings: string;
  availability: string;
  state: "on" | "off" | "needsConfig" | "failed" | "builtin";
};
const PLUGINS: Plugin[] = [
  {
    id: "slack",
    name: "Slack",
    version: "0.1.0-rc.21",
    brings: "渠道 · 登录 · 通讯录",
    availability: "所有组织",
    state: "needsConfig",
  },
  {
    id: "github",
    name: "GitHub",
    version: "0.1.0-rc.6",
    brings: "连接器 · 技能 ×2",
    availability: "组织自选",
    state: "on",
  },
  {
    id: "skills-core",
    name: "skills-core",
    version: "0.1.0-rc.4",
    brings: "技能 ×6",
    availability: "内置",
    state: "builtin",
  },
  {
    id: "memory",
    name: "记忆",
    version: "0.1.0-rc.4",
    brings: "扩展 · 技能",
    availability: "组织自选",
    state: "failed",
  },
  {
    id: "collab",
    name: "协作",
    version: "0.1.0-rc.3",
    brings: "扩展 · 页面",
    availability: "本组织上传",
    state: "off",
  },
];

const PLUGIN_STATE: Record<
  Plugin["state"],
  { label: string; tone: "ok" | "warn" | "fail" | "muted" }
> = {
  on: { label: "已开启", tone: "ok" },
  builtin: { label: "内置 · 始终开启", tone: "ok" },
  off: { label: "已关闭", tone: "muted" },
  needsConfig: { label: "待配置", tone: "warn" },
  failed: { label: "启动失败", tone: "fail" },
};

function PluginCards({ role }: { role: Role }) {
  const admin = role === "admin";
  return (
    <Stack gap={24}>
      <CardGrid label="插件">
        {PLUGINS.filter((p) => admin || p.state !== "off").map((p) => (
          <ObjectCard
            key={p.id}
            avatar={{ image: null }}
            title={p.name}
            href="#"
            chips={[
              { label: p.availability },
              ...(p.state === "needsConfig" ? [{ label: "待配置", tone: "warn" as const }] : []),
            ]}
            description={p.brings}
            meta={[p.id, p.version]}
            state={PLUGIN_STATE[p.state]}
            {...(admin && p.state === "needsConfig"
              ? { primary: { label: "配置", onSelect: noop } }
              : admin && p.state === "off"
                ? { primary: { label: "开启", onSelect: noop } }
                : {})}
          />
        ))}
      </CardGrid>
      {admin ? (
        <Stack gap={8}>
          <Text variant="h2" as="h2">
            部署扩展
          </Text>
          <Text variant="prose" tone="muted">
            写在启动配置里、或由多个插件提供的扩展。
          </Text>
          <CardGrid label="部署扩展">
            <ObjectCard
              avatar={{ image: null }}
              title="object-store-s3"
              mono
              href="#"
              chips={[{ label: "部署管理" }]}
              description="对象存储（S3 兼容）"
              meta={["object-store-s3", "0.1.0-rc.9"]}
              state={{ label: "运行中", tone: "ok" }}
            />
          </CardGrid>
        </Stack>
      ) : null}
    </Stack>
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
  const [uploading, setUploading] = useState(false);
  const [search, setSearch] = useState("");
  return (
    <>
      <SettingsPage
        header={{
          path: [{ label: "Capybara", href: "#" }, { label: "个性化" }, { label: page.title }],
          title: "个性化",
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
          // the plugins page keeps its Marketplace tab (admins) and its search
          ...(shown === "plugins" && role === "admin"
            ? {
                tabs: [
                  { id: "plugins", label: "插件", count: PLUGINS.length },
                  { id: "market", label: "插件市场", count: 12, href: "#" },
                ],
                activeTab: "plugins",
              }
            : {}),
          ...(shown === "plugins"
            ? { search: { label: "搜索插件", value: search, onChange: setSearch } }
            : {}),
        }}
        nav={personalizeNav(role)}
        activeNav={shown}
      >
        <Stack gap={16}>
          <RoleNote role={role} onRole={onRole} note={page.note(role)} />
          {shown === "skills" ? (
            <SkillCards role={role} />
          ) : shown === "connectors" ? (
            <ConnectorCards role={role} />
          ) : shown === "channels" ? (
            <ChannelCards role={role} />
          ) : (
            <PluginCards role={role} />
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
