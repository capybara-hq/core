"use client";

import {
  AppShell,
  Badge,
  Button,
  Callout,
  Card,
  type Column,
  ContentSection,
  DataTable,
  DetailPage,
  Disclosure,
  Field,
  FormSection,
  Input,
  ItemList,
  KeyValue,
  LinkButton,
  ListPage,
  ObjectMark,
  PageLevelContext,
  RadioGroup,
  Segmented,
  Sheet,
  Stack,
  StatusMark,
  Subsection,
  SwitchField,
  Text,
  TextLink,
} from "@capybara-hq/design";
import { type ReactNode, useEffect, useState } from "react";
import { ADMIN_PAGES as NAV } from "../../components/admin-nav";
import { COMMANDS } from "./fixtures";
import { sidebarProps } from "./shell-fixture";

/**
 * `/dev/ui/pages/proto-pkg-<view>`: the prototype of acceptance item #55 (design
 * `docs/superpowers/specs/2026-12-06-plugin-package-extension-split-design.md`): a plugin is the
 * package (its contents, permissions, versions and scope); its extension is configured on its own
 * page, whatever plugin it comes from. Drawn only from `@capybara-hq/design` with fake data.
 *
 * - `index`: every view with its parameters.
 * - `platform-plugin?tab=components|permissions|versions|scope`: the super admin's package page.
 * - `platform-extension?ext=slack|jina|openai|openapi|ticket`: the super admin's extension page,
 *   its sections generated from the fixture's points, field hints, guides and kernel panels.
 * - `platform-models`: 模型 with a model service's Sheet, which opens the extension page.
 * - `org-plugin?role=admin|member&tab=overview|components|permissions`: the org's package page.
 * - `org-extension?role=admin|member`: the org's extension page.
 *
 * The sections are drawn `layout="stacked"`: a stand-in for the template rule the spec proposes
 * (a DetailPage stacks its sections at every count). Not a shipped page: no kernel, no plugin.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export type PackagePrototypeView =
  | "index"
  | "platform-plugin"
  | "platform-extension"
  | "platform-models"
  | "org-plugin"
  | "org-extension";

const noop = () => {};
const BASE = "/dev/ui/pages/proto-pkg-";
const STACKED = "stacked" as const;

/** A query parameter, read after hydration (the server render uses the default). */
function useParam<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const [value, setValue] = useState<T>(fallback);
  useEffect(() => {
    const raw = new URLSearchParams(window.location.search).get(name);
    const hit = allowed.find((a) => a === raw);
    if (hit !== undefined) setValue(hit);
  }, [name, allowed]);
  return value;
}

/** A tab kept in the address (`?tab=`), replacing the history entry like the real pages. */
function useTabParam<T extends string>(
  allowed: readonly T[],
  fallback: T,
): [T, (t: string) => void] {
  const initial = useParam("tab", allowed, fallback);
  const [tab, setTab] = useState<T>(fallback);
  useEffect(() => setTab(initial), [initial]);
  const change = (t: string) => {
    const hit = allowed.find((a) => a === t) ?? fallback;
    setTab(hit);
    const url = new URL(window.location.href);
    url.searchParams.set("tab", hit);
    window.history.replaceState(null, "", url);
  };
  return [tab, change];
}

type Role = "admin" | "member";
const ROLES = ["admin", "member"] as const;

/** The prototype's role switch for the org views: a quiet note above the content. */
function RoleNote({ role, view }: { role: Role; view: string }) {
  const go = (r: string) => {
    const url = new URL(window.location.href);
    url.searchParams.set("role", r);
    window.location.assign(url.toString());
  };
  return (
    <Callout tone="info">
      <Stack direction="row" gap={12} align="center" wrap>
        <Text variant="small">原型 · 以此角色查看 {view}</Text>
        <Segmented
          label="角色"
          density="dense"
          value={role}
          onChange={go}
          options={[
            { value: "admin", label: "组织管理员" },
            { value: "member", label: "成员" },
          ]}
        />
      </Stack>
    </Callout>
  );
}

// ---------- fixtures: one generic extension model ----------

type CfgField = {
  key: string;
  label: string;
  secret?: boolean;
  value?: string;
  help?: string;
  /** The `capability` UI hint: the points the field belongs to (none: the shared config section). */
  hint?: string[];
};

/** A kernel-owned panel's state (only the points the web has a panel for draw one). */
type Panel = {
  marks?: { status: "success" | "failed" | "waiting"; label: string };
  rows: { k: string; v: ReactNode }[];
  links?: { label: string; href: string }[];
  extra?: ReactNode;
};

type Guide = { title: string; state: string; tone?: "warn" | "fail"; capability?: string };

type Ext = {
  name: string;
  label: string;
  /** The plugin package it ships in (its canonical item), or null for a deployment extension. */
  pkg: { label: string; version: string; newer?: string } | null;
  provides: string[];
  fields: CfgField[];
  /** Setup guides; `capability` (the guide's point, core#1509) places one in its section. */
  guides: Guide[];
  panels: Record<string, Panel>;
  replicas: { id: string; ok: boolean; note?: string }[];
  realm: "isolated" | "full-access";
  approved: string;
  pending?: string;
  source: string;
};

/** The extension point's human name and what its section is for (the web's point registry). */
const POINTS: Record<string, { title: string; description: string }> = {
  channel: {
    title: "渠道",
    description: "让成员在 IM 里和智能体对话。连接在各组织的「渠道」页创建。",
  },
  "identity-source": {
    title: "登录",
    description: "成员用外部账号登录。登录发生在进入组织之前，设置只属于平台。",
  },
  directory: {
    title: "通讯录",
    description: "定时把外部成员同步为组织成员。组织可以保存自己的值。",
  },
  "model-provider": {
    title: "模型服务",
    description: "提供聊天、向量和图片模型。模型的开关和价格在「模型」页。",
  },
  "web-search": { title: "网页搜索", description: "智能体的网页搜索工具使用它。" },
  "web-fetch": { title: "网页读取", description: "智能体读取网页正文时使用它。" },
  connector: { title: "连接器协议", description: "组织用它的连接器模板创建连接器。" },
};
const pointName = (id: string) => id.split("@")[0] ?? id;
/** The points the web draws a kernel panel for (`PANEL_POINTS`). */
const PANEL_POINTS = ["channel", "identity-source", "directory"];

const SLACK: Ext = {
  name: "slack",
  label: "Slack",
  pkg: { label: "Slack", version: "0.1.0-rc.20", newer: "0.1.0-rc.21" },
  provides: ["channel@1", "identity-source@1", "directory@1"],
  fields: [
    {
      key: "clientId",
      label: "客户端 ID",
      value: "1234567890.9876543210",
      hint: ["identity-source@1"],
    },
    { key: "clientSecret", label: "客户端密钥", secret: true, hint: ["identity-source@1"] },
    {
      key: "teamId",
      label: "工作区 ID",
      value: "T0123ABCD",
      hint: ["directory@1"],
      help: "组织可覆盖",
    },
    {
      key: "botToken",
      label: "机器人令牌",
      secret: true,
      hint: ["directory@1"],
      help: "组织可覆盖",
    },
    {
      key: "apiUrl",
      label: "API 地址",
      value: "https://slack.com/api/",
      hint: ["channel@1", "directory@1"],
      help: "只在测试或经代理访问 Slack 时修改",
    },
  ],
  guides: [
    { title: "创建 Slack 应用", state: "3 项检查通过" },
    {
      title: "Sign in with Slack",
      state: "回调地址未登记",
      tone: "warn",
      capability: "identity-source@1",
    },
  ],
  panels: {
    channel: {
      marks: { status: "failed", label: "1 个连接出错" },
      rows: [
        { k: "渠道连接", v: "5 个，分布在 3 个组织" },
        { k: "出错", v: "Beta Labs · 客服机器人：机器人令牌已撤销" },
      ],
      links: [{ label: "在当前组织新建 Slack 连接", href: "#" }],
    },
    "identity-source": {
      marks: { status: "success", label: "已在登录页显示" },
      rows: [{ k: "回调地址", v: "https://capybara.example.com/api/v1/auth/sso/slack/callback" }],
      links: [{ label: "部署设置：登录方式", href: "#" }],
    },
    directory: {
      marks: { status: "failed", label: "1 个组织同步失败" },
      rows: [
        { k: "同步", v: "4 个组织 · 2 个正常 · 1 个失败 · 共 233 人" },
        { k: "下次同步", v: "约 14:00" },
      ],
      extra: (
        <ItemList
          label="需要处理的组织"
          rows={[
            {
              id: "beta",
              title: "Beta Labs",
              meta: "本组织的值 · 41 人 · 12-05 13:00 · Slack 拒绝了机器人令牌",
              status: { label: "失败", tone: "fail" },
            },
          ]}
        />
      ),
    },
  },
  replicas: [
    { id: "api-7f9c", ok: true },
    { id: "gateway-1", ok: true },
    { id: "gateway-2", ok: false, note: "连接 slack.com 超时（仍在提供 0.1.0-rc.19）" },
  ],
  realm: "isolated",
  approved: "0.1.0-rc.20 于 12-03 10:12 批准",
  pending: "0.1.0-rc.21",
  source: "官方市场",
};

const JINA: Ext = {
  name: "jina",
  label: "Jina",
  pkg: { label: "Jina", version: "0.1.0-rc.6" },
  provides: ["web-search@1", "web-fetch@1"],
  fields: [
    { key: "apiKey", label: "API 密钥", secret: true },
    { key: "timeout", label: "超时（秒）", value: "20" },
  ],
  guides: [{ title: "获取 Jina API 密钥", state: "1 项检查通过" }],
  panels: {},
  replicas: [
    { id: "api-7f9c", ok: true },
    { id: "api-2b10", ok: true },
  ],
  realm: "isolated",
  approved: "0.1.0-rc.6 于 12-01 09:40 批准",
  source: "官方市场",
};

const OPENAI: Ext = {
  name: "openai",
  label: "OpenAI",
  pkg: { label: "OpenAI", version: "0.1.0-rc.8" },
  provides: ["model-provider@2"],
  fields: [
    { key: "apiKey", label: "API 密钥", secret: true },
    { key: "baseUrl", label: "接口地址", value: "https://api.openai.com/v1" },
  ],
  guides: [],
  panels: {},
  replicas: [
    { id: "api-7f9c", ok: true },
    { id: "api-2b10", ok: true },
  ],
  realm: "isolated",
  approved: "0.1.0-rc.8 于 11-28 16:02 批准",
  source: "官方市场",
};

const OPENAPI: Ext = {
  name: "connector-openapi",
  label: "OpenAPI 连接器",
  pkg: { label: "OpenAPI 连接器", version: "0.1.0-rc.4" },
  provides: ["connector@1"],
  fields: [],
  guides: [],
  panels: {},
  replicas: [{ id: "api-7f9c", ok: true }],
  realm: "isolated",
  approved: "0.1.0-rc.4 于 11-20 11:15 批准",
  source: "官方市场",
};

/** A minimal third-party extension: no extension point, a config schema of two fields. */
const TICKET: Ext = {
  name: "acme-ticket-sync",
  label: "工单同步",
  pkg: { label: "工单同步", version: "1.2.0" },
  provides: [],
  fields: [
    { key: "endpoint", label: "工单系统地址", value: "https://tickets.acme.internal" },
    { key: "token", label: "访问令牌", secret: true },
  ],
  guides: [],
  panels: {},
  replicas: [{ id: "api-7f9c", ok: true }],
  realm: "isolated",
  approved: "1.2.0 于 12-04 15:30 批准",
  source: "企业上传（Acme）",
};

const EXTS = { slack: SLACK, jina: JINA, openai: OPENAI, openapi: OPENAPI, ticket: TICKET };
type ExtKey = keyof typeof EXTS;
const EXT_KEYS = Object.keys(EXTS) as ExtKey[];

// ---------- the skeleton: sections generated from the extension, never from its name ----------

type Section =
  | { kind: "point"; point: string; fields: CfgField[] }
  | { kind: "config"; fields: CfgField[]; readers: string[] }
  | { kind: "guides" };

/**
 * The fixed skeleton (spec §3): run state, one section per provided point that has a kernel panel
 * or fields hinted to it alone, config (every other field), setup guides, details. Empty ones drop.
 */
function sectionsOf(e: Ext): Section[] {
  const own = (p: string) => e.fields.filter((f) => f.hint?.length === 1 && f.hint[0] === p);
  const guided = (p: string) => e.guides.some((g) => g.capability === p);
  const points: Section[] = e.provides
    .filter((p) => PANEL_POINTS.includes(pointName(p)) || own(p).length > 0 || guided(p))
    .map((p) => ({ kind: "point", point: p, fields: own(p) }));
  // no hint at all and exactly one point: the point's section takes the fields (a model provider)
  const unhinted = e.fields.every((f) => (f.hint ?? []).length === 0);
  const only = e.provides[0];
  if (unhinted && e.provides.length === 1 && only !== undefined && e.fields.length > 0) {
    return [{ kind: "point", point: only, fields: e.fields }, ...guidesOf(e)];
  }
  const placed = new Set(points.flatMap((s) => (s.kind === "point" ? s.fields : [])));
  const rest = e.fields.filter((f) => !placed.has(f));
  const readers = [
    ...new Set(
      rest.flatMap((f) => (f.hint?.length ? f.hint : e.provides)).map((p) => pointName(p)),
    ),
  ];
  return [
    ...points,
    ...(rest.length > 0 ? [{ kind: "config" as const, fields: rest, readers }] : []),
    ...guidesOf(e),
  ];
}
/** Guides without a provided point of their own stay in the setup guides section (core#1509). */
const looseGuides = (e: Ext) =>
  e.guides.filter((g) => g.capability === undefined || !e.provides.includes(g.capability));
const guidesOf = (e: Ext): Section[] => (looseGuides(e).length > 0 ? [{ kind: "guides" }] : []);

function GuideList({ guides }: { guides: Guide[] }) {
  return (
    <ItemList
      label="接入指南"
      rows={guides.map((g) => ({
        id: g.title,
        title: g.title,
        href: "#",
        status: { label: g.state, ...(g.tone !== undefined && { tone: g.tone }) },
      }))}
    />
  );
}

function FieldInput({ f }: { f: CfgField }) {
  return f.secret ? (
    <Stack gap={8}>
      <Field label={f.label} {...(f.help !== undefined && { help: f.help })}>
        <Input type="password" value="" placeholder="已设置" disabled onChange={noop} />
      </Field>
      <Stack direction="row" gap={8}>
        <Button density="dense">替换</Button>
        <Button density="dense" variant="danger">
          清除
        </Button>
      </Stack>
    </Stack>
  ) : (
    <Field label={f.label} {...(f.help !== undefined && { help: f.help })}>
      <Input value={f.value ?? ""} onChange={noop} />
    </Field>
  );
}

function SaveRow() {
  return (
    <Stack direction="row" gap={12} align="center">
      <Text variant="small" tone="muted">
        保存后扩展会重新加载（约 30 秒）
      </Text>
      <Button variant="primary" disabled>
        保存
      </Button>
    </Stack>
  );
}

function Links({ links }: { links: { label: string; href: string }[] }) {
  return (
    <Stack direction="row" gap={16} wrap>
      {links.map((l) => (
        <Text key={l.label}>
          <TextLink href={l.href}>{l.label}</TextLink>
        </Text>
      ))}
    </Stack>
  );
}

const platformPluginHref = (tab?: string) => `${BASE}platform-plugin${tab ? `?tab=${tab}` : ""}`;
const platformExtHref = (k: ExtKey) => `${BASE}platform-extension?ext=${k}`;
const orgPluginHref = (role: Role, tab?: string) =>
  `${BASE}org-plugin?role=${role}${tab ? `&tab=${tab}` : ""}`;
const orgExtHref = (role: Role) => `${BASE}org-extension?role=${role}`;

/** The run state section: the switch, the state, replicas, the version it runs and its package. */
function PlatformStatus({ e }: { e: Ext }) {
  const [on, setOn] = useState(true);
  const failed = e.replicas.filter((r) => !r.ok).length;
  const names = e.provides.map((p) => POINTS[pointName(p)]?.title ?? pointName(p));
  return (
    <FormSection
      id="extension-status"
      layout={STACKED}
      title="运行状态"
      description={
        names.length > 0
          ? `平台是否运行${e.label}：${names.join(" · ")}。停用后所有组织都停止使用。`
          : `平台是否运行${e.label}。停用后所有组织都停止使用。`
      }
    >
      <Stack gap={12}>
        {e.pending !== undefined && e.pkg !== null && (
          <Callout tone="warn" action={{ label: "确认权限", href: "#" }}>
            {`${e.pending} 需要确认新增的 2 项权限。确认前继续运行已批准的 ${e.pkg.version}。`}
          </Callout>
        )}
        <SwitchField label={`在平台运行 ${e.label}`} checked={on} onChange={setOn} />
        <KeyValue
          keyWidth="10ch"
          rows={[
            {
              k: "状态",
              v:
                failed > 0 ? (
                  <StatusMark status="waiting" label="部分副本失败" />
                ) : (
                  <StatusMark status="success" label="运行中" />
                ),
            },
            { k: "副本", v: `${e.replicas.length - failed} / ${e.replicas.length} 正常` },
            { k: "版本", v: e.pkg?.version ?? "—", mono: true },
            { k: "运行方式", v: e.realm === "isolated" ? "隔离进程" : "内核进程（完全访问）" },
            ...(e.pkg !== null
              ? [
                  {
                    k: "插件包",
                    v: (
                      <Stack gap={4}>
                        <Text>
                          <TextLink href={platformPluginHref()}>{e.pkg.label}</TextLink>
                        </Text>
                        {e.pkg.newer !== undefined && (
                          <Text variant="small" tone="muted">
                            {`插件包有新版本 ${e.pkg.newer}：`}
                            <TextLink href={platformPluginHref("versions")}>
                              在插件包里更新
                            </TextLink>
                          </Text>
                        )}
                      </Stack>
                    ),
                  },
                ]
              : []),
          ]}
        />
        <Disclosure summary="各副本状态" defaultOpen={failed > 0}>
          <ItemList
            label="各副本状态"
            rows={e.replicas.map((r) => ({
              id: r.id,
              title: r.id,
              meta: r.note ?? "心跳 8 秒前",
              status: r.ok ? { label: "运行中" } : { label: "失败", tone: "fail" as const },
            }))}
          />
        </Disclosure>
        <Text variant="small" tone="muted">
          版本随插件包：更新和回退在插件包的「版本」里进行。
        </Text>
      </Stack>
    </FormSection>
  );
}

function PointSection({ e, s }: { e: Ext; s: Extract<Section, { kind: "point" }> }) {
  const p = pointName(s.point);
  const meta = POINTS[p] ?? { title: p, description: "" };
  const panel = e.panels[p];
  return (
    <FormSection
      id={`capability-${p}`}
      layout={STACKED}
      title={meta.title}
      {...(panel?.marks !== undefined && {
        marks: <StatusMark status={panel.marks.status} label={panel.marks.label} />,
      })}
      description={meta.description}
    >
      <Stack gap={16}>
        {panel !== undefined && <KeyValue keyWidth="10ch" rows={panel.rows} />}
        {panel?.extra}
        {s.fields.length > 0 && (
          <Subsection title={panel !== undefined ? "设置" : ""}>
            {s.fields.map((f) => (
              <FieldInput key={f.key} f={f} />
            ))}
            <SaveRow />
          </Subsection>
        )}
        {e.guides.some((g) => g.capability === s.point) && (
          <GuideList guides={e.guides.filter((g) => g.capability === s.point)} />
        )}
        {p === "model-provider" && (
          <Links links={[{ label: "在「模型」页管理模型", href: `${BASE}platform-models` }]} />
        )}
        {panel?.links !== undefined && <Links links={panel.links} />}
      </Stack>
    </FormSection>
  );
}

function ConfigSection({ s }: { s: Extract<Section, { kind: "config" }> }) {
  const names = s.readers.map((r) => POINTS[r]?.title ?? r);
  return (
    <FormSection
      id="capability-config"
      layout={STACKED}
      title="配置"
      description={
        names.length > 1
          ? `${names.join("和")}都会用到这些设置。`
          : names.length === 1
            ? `${names[0]}使用这些设置。`
            : "这个扩展的设置。"
      }
    >
      <Stack gap={16}>
        {s.fields.map((f) => (
          <FieldInput key={f.key} f={f} />
        ))}
        <SaveRow />
      </Stack>
    </FormSection>
  );
}

function GuidesSection({ e }: { e: Ext }) {
  return (
    <FormSection
      id="extension-guides"
      layout={STACKED}
      title="接入指南"
      description="不属于某一项能力的部署指南，检查项按已保存的配置运行。"
    >
      <GuideList guides={looseGuides(e)} />
    </FormSection>
  );
}

function DetailsSection({ e, org }: { e: Ext; org?: Role }) {
  const names = e.provides.map((p) => POINTS[pointName(p)]?.title ?? pointName(p));
  return (
    <FormSection id="extension-details" layout={STACKED} title="扩展详情">
      <KeyValue
        keyWidth="10ch"
        rows={[
          { k: "能力", v: names.length > 0 ? names.join(" · ") : "无扩展点（仅配置）" },
          ...(org === "member"
            ? []
            : [
                {
                  k: "权限",
                  v: (
                    <Stack gap={4}>
                      <Text tone="muted">{`运行在 ${e.approved}的授权下`}</Text>
                      <Text>
                        <TextLink
                          href={
                            org === "admin"
                              ? orgPluginHref("admin", "permissions")
                              : platformPluginHref("permissions")
                          }
                        >
                          查看插件包声明的权限
                        </TextLink>
                      </Text>
                    </Stack>
                  ),
                },
              ]),
          ...(org === undefined
            ? [{ k: "来源", v: e.source }]
            : [{ k: "可用范围", v: "所有组织" }]),
          { k: "扩展", v: e.name, mono: true },
          ...(org === undefined ? [{ k: "包摘要", v: "9f2c41d0a7be33e1", mono: true }] : []),
        ]}
      />
    </FormSection>
  );
}

function PlatformExtensionPage({ k }: { k: ExtKey }) {
  const e = EXTS[k];
  const sections = sectionsOf(e);
  return (
    <DetailPage
      header={{
        path: [
          { label: "平台", href: "/dev/ui" },
          { label: "插件", href: "#" },
          ...(e.pkg !== null ? [{ label: e.pkg.label, href: platformPluginHref() }] : []),
          { label: "扩展" },
        ],
        avatar: <ObjectMark size={40} text={e.label} image={null} />,
        title: e.label,
        status: <Badge>扩展</Badge>,
        ...(e.pkg !== null && { description: `插件包 ${e.pkg.label} 中的扩展` }),
        actions: [
          {
            label: "更多",
            menu: [
              { label: "清空配置", onSelect: noop },
              { label: "卸载扩展", onSelect: noop, danger: true },
            ],
          },
        ],
      }}
    >
      <PlatformStatus e={e} />
      {sections.map((s) =>
        s.kind === "point" ? (
          <PointSection key={s.point} e={e} s={s} />
        ) : s.kind === "config" ? (
          <ConfigSection key="config" s={s} />
        ) : (
          <GuidesSection key="guides" e={e} />
        ),
      )}
      <DetailsSection e={e} />
    </DetailPage>
  );
}

// ---------- the platform package page ----------

const PLATFORM_TABS = ["components", "permissions", "versions", "scope"] as const;

function PackageFacts({ org }: { org?: boolean }) {
  return (
    <Stack gap={12}>
      <Text variant="prose" tone="muted">
        Slack 渠道、登录和通讯录：成员在 Slack 里和智能体对话，用 Slack
        账号登录，工作区成员按小时同步到组织。
      </Text>
      <KeyValue
        keyWidth="10ch"
        rows={[
          { k: "包", v: "@capybara-hq/plugin-slack", mono: true },
          { k: "来源", v: "官方市场" },
          { k: "发布者", v: "capybara-hq（已验证）" },
          ...(org
            ? [{ k: "版本", v: "0.1.0-rc.20（平台管理）" }]
            : [
                { k: "所有者", v: "平台" },
                { k: "可用范围", v: "所有组织 · 3 个组织在用" },
                { k: "权限", v: "14 项 · 0.1.0-rc.21 待确认" },
                { k: "许可证", v: "Apache-2.0" },
              ]),
        ]}
      />
    </Stack>
  );
}

/** The components tab: the package's contents; the extension row opens the extension page. */
function ComponentsTab({ extHref, extState }: { extHref: string; extState: string }) {
  return (
    <Stack gap={24}>
      <ContentSection title="扩展" count={1} description="可运行的组件。运行、副本和配置在扩展页。">
        <ItemList
          label="扩展"
          rows={[
            {
              id: "slack",
              mark: { text: "Slack" },
              title: "Slack",
              code: "slack",
              meta: `渠道 · 登录 · 通讯录 · ${extState}`,
              status: { label: "运行中" },
              href: extHref,
              actions: (
                <LinkButton density="dense" href={extHref}>
                  打开扩展页
                </LinkButton>
              ),
            },
          ]}
        />
      </ContentSection>
      <ContentSection title="技能" count={1}>
        <ItemList
          label="技能"
          rows={[{ id: "s", title: "slack-search", meta: "搜索 Slack 消息 · 跟随插件", href: "#" }]}
        />
      </ContentSection>
      <ContentSection title="连接器模板" count={1}>
        <ItemList
          label="连接器模板"
          rows={[{ id: "c", title: "Slack MCP", meta: "MCP · OAuth · 跟随插件", href: "#" }]}
        />
      </ContentSection>
      <ContentSection title="智能体模板" count={1}>
        <ItemList
          label="智能体模板"
          rows={[
            { id: "a", title: "Slack 值班助手", meta: "使用 slack-search · 跟随插件", href: "#" },
          ]}
        />
      </ContentSection>
    </Stack>
  );
}

/** The permissions tab: what the revision declares, where it runs, and each revision's approval. */
function PermissionsTab({ org }: { org?: boolean }) {
  return (
    <Stack gap={24}>
      <ContentSection title="运行位置" description="平台运行的版本 0.1.0-rc.20。">
        <ItemList
          label="运行位置"
          rows={[
            { id: "server", title: "服务器", meta: "在隔离进程中运行", status: { label: "隔离" } },
            { id: "browser", title: "浏览器", meta: "没有客户端代码" },
          ]}
        />
      </ContentSection>
      <ContentSection
        title="声明的权限"
        count={14}
        description="包的这个版本声明的权限，按风险分组。"
      >
        <Stack gap={12}>
          <ItemList
            label="需要注意的权限"
            rows={[
              {
                id: "net",
                title: "网络",
                code: "3 项",
                meta: "访问 Slack 的 Web API 和 OAuth 端点 · slack.com, api.slack.com, files.slack.com",
                status: { label: "敏感", tone: "warn" },
              },
              {
                id: "dir",
                title: "组织成员",
                code: "2 项",
                meta: "按通讯录新增和移除组织成员",
                status: { label: "资源管理", tone: "warn" },
              },
            ]}
          />
          <Disclosure summary="常规 · 9 项，3 种用途">
            <ItemList
              label="常规"
              rows={[
                { id: "kv", title: "键值存储", code: "2 项", meta: "保存同步游标" },
                { id: "jobs", title: "定时任务", code: "1 项", meta: "每小时同步通讯录" },
                { id: "ui", title: "界面", code: "6 项", meta: "渠道连接的设置界面" },
              ]}
            />
          </Disclosure>
        </Stack>
      </ContentSection>
      {org ? (
        <ContentSection title="批准">
          <Text variant="prose" tone="muted">
            超级管理员在 12-03 批准了 0.1.0-rc.20，可用范围：所有组织。本组织启用时不需要再次确认。
          </Text>
        </ContentSection>
      ) : (
        <ContentSection title="各版本的批准" description="每个版本单独批准；未确认的版本不会运行。">
          <ItemList
            label="各版本的批准"
            rows={[
              {
                id: "21",
                title: "0.1.0-rc.21",
                meta: "新增 2 项：网络 files.slack.com · 定时任务",
                status: { label: "待确认", tone: "warn" },
                actions: (
                  <LinkButton density="dense" href="#">
                    确认权限
                  </LinkButton>
                ),
              },
              {
                id: "20",
                title: "0.1.0-rc.20",
                meta: "12-03 10:12 由 grant 批准（导入时）· 平台正在运行",
                status: { label: "已批准" },
              },
              {
                id: "19",
                title: "0.1.0-rc.19",
                meta: "12-03 被 0.1.0-rc.20 取代",
                status: { label: "已退役" },
              },
            ]}
          />
        </ContentSection>
      )}
    </Stack>
  );
}

type Version = { v: string; state: string; perms: string; source: string; at: string };
const VERSIONS: Version[] = [
  {
    v: "0.1.0-rc.21",
    state: "已导入 · 可更新",
    perms: "新增 2 项",
    source: "官方市场",
    at: "12-06 09:12",
  },
  { v: "0.1.0-rc.20", state: "平台当前", perms: "—", source: "官方市场", at: "12-03 10:12" },
  { v: "0.1.0-rc.19", state: "", perms: "—", source: "官方市场", at: "11-30 18:40" },
];

function VersionsTab() {
  const columns: Column<Version>[] = [
    { key: "v", header: "版本", cell: (r) => r.v },
    { key: "state", header: "状态", cell: (r) => r.state || "—" },
    { key: "perms", header: "权限变化", tone: "muted", cell: (r) => r.perms },
    { key: "source", header: "来源", tone: "muted", cell: (r) => r.source },
    { key: "at", header: "导入时间", tone: "muted", cell: (r) => r.at },
  ];
  return (
    <Stack gap={12}>
      <Callout tone="info">
        版本是插件包的属性：更新会同时换掉扩展、技能和模板。新增的权限在更新时确认。
      </Callout>
      <DataTable
        label="版本"
        columns={columns}
        rows={VERSIONS}
        rowKey={(r) => r.v}
        state="ready"
        empty={{ title: "—" }}
        rowMenu={(r) =>
          r.state === "平台当前"
            ? []
            : [{ label: r.v > "0.1.0-rc.20" ? `更新到 ${r.v}` : `回退到 ${r.v}`, onSelect: noop }]
        }
      />
    </Stack>
  );
}

type OrgRow = { id: string; name: string; slug: string; state: string };
const ORGS: OrgRow[] = [
  { id: "1", name: "Acme", slug: "acme", state: "已启用" },
  { id: "2", name: "Beta Labs", slug: "beta", state: "已启用" },
  { id: "3", name: "研发中心", slug: "rd", state: "已启用" },
  { id: "4", name: "Gamma", slug: "gamma", state: "未启用" },
];

function ScopeTab() {
  const columns: Column<OrgRow>[] = [
    { key: "name", header: "组织", cell: (o) => o.name },
    { key: "slug", header: "标识", tone: "muted", cell: (o) => o.slug },
    { key: "state", header: "插件", cell: (o) => o.state },
  ];
  return (
    <Stack gap={12}>
      <Text variant="prose" tone="muted">
        所有组织都可以启用这个插件，3 个组织已启用。扩展在各组织的运行和同步在扩展页。
      </Text>
      <DataTable
        label="范围"
        columns={columns}
        rows={ORGS}
        rowKey={(o) => o.id}
        state="ready"
        empty={{ title: "—" }}
      />
    </Stack>
  );
}

function PlatformPluginPage() {
  const [tab, setTab] = useTabParam(PLATFORM_TABS, "components");
  return (
    <DetailPage
      header={{
        path: [
          { label: "平台", href: "/dev/ui" },
          { label: "插件", href: "#" },
          { label: "Slack" },
        ],
        avatar: <ObjectMark size={40} text="Slack" image={null} />,
        title: "Slack",
        count: "0.1.0-rc.20",
        status: <Badge>所有组织</Badge>,
        actions: [
          { label: "设置范围", variant: "default", onSelect: noop },
          { label: "停用插件", variant: "default", onSelect: noop },
          { label: "更新到 0.1.0-rc.21", variant: "primary", onSelect: noop },
          { label: "更多", menu: [{ label: "删除", danger: true, onSelect: noop }] },
        ],
      }}
      facts={<PackageFacts />}
      tabs={{
        label: "插件",
        items: [
          { id: "components", label: "组件", count: 4 },
          { id: "permissions", label: "权限" },
          { id: "versions", label: "版本", count: 3 },
          { id: "scope", label: "范围" },
        ],
        value: tab,
        onChange: setTab,
      }}
    >
      {tab === "components" ? (
        <ComponentsTab extHref={platformExtHref("slack")} extState="2 / 3 副本正常" />
      ) : tab === "permissions" ? (
        <PermissionsTab />
      ) : tab === "versions" ? (
        <VersionsTab />
      ) : (
        <ScopeTab />
      )}
    </DetailPage>
  );
}

// ---------- the models page with a model service's Sheet ----------

function PlatformModelsPage() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <ListPage
        header={{
          path: [{ label: "平台", href: "/dev/ui" }, { label: "模型" }],
          title: "模型",
          tabs: [
            { id: "models", label: "模型" },
            { id: "purposes", label: "用途默认" },
          ],
          activeTab: "models",
        }}
      >
        <FormSection
          id="services"
          title="模型服务"
          description="提供模型的扩展。点一个服务修改它的密钥和地址。"
        >
          <ItemList
            label="模型服务"
            rows={[
              {
                id: "openai",
                mark: { text: "OpenAI" },
                title: "OpenAI",
                meta: "12 个模型 · 0.1.0-rc.8",
                status: { label: "运行中" },
                actions: (
                  <Button density="dense" onClick={() => setOpen(true)}>
                    配置
                  </Button>
                ),
              },
              {
                id: "anthropic",
                mark: { text: "Anthropic" },
                title: "Anthropic",
                meta: "6 个模型 · 0.1.0-rc.9",
                status: { label: "运行中" },
                actions: <Button density="dense">配置</Button>,
              },
            ]}
          />
        </FormSection>
        <FormSection
          id="models"
          title="模型"
          description="平台上可用的模型，各组织在此范围内开关。"
        >
          <ItemList
            label="模型"
            rows={[
              {
                id: "m1",
                title: "gpt-5.2",
                meta: "OpenAI · 聊天 · 视觉",
                status: { label: "已启用" },
              },
              {
                id: "m2",
                title: "claude-opus-5",
                meta: "Anthropic · 聊天 · 视觉",
                status: { label: "已启用" },
              },
              {
                id: "m3",
                title: "text-embedding-4",
                meta: "OpenAI · 向量",
                status: { label: "已停用" },
              },
            ]}
          />
        </FormSection>
      </ListPage>
      {open && (
        <Sheet
          open
          onOpenChange={(o) => {
            if (!o) setOpen(false);
          }}
          title="OpenAI"
          mark={{ text: "OpenAI", image: null }}
          meta="模型服务 · 0.1.0-rc.8"
          width={720}
          openHref={platformExtHref("openai")}
          footer={<SaveRow />}
        >
          <Stack gap={16}>
            <Stack direction="row" gap={8} align="center">
              <StatusMark status="success" label="运行中" />
              <Text variant="small" tone="muted">
                运行状态、副本和权限在扩展页。
              </Text>
            </Stack>
            <Subsection title="模型服务" variant="divided">
              {OPENAI.fields.map((f) => (
                <FieldInput key={f.key} f={f} />
              ))}
            </Subsection>
            <Text>
              <TextLink href={platformExtHref("openai")}>打开 OpenAI 扩展页</TextLink>
            </Text>
          </Stack>
        </Sheet>
      )}
    </>
  );
}

// ---------- the org's package page ----------

const ORG_TABS = ["overview", "components", "permissions"] as const;

function OrgPluginPage() {
  const role = useParam("role", ROLES, "admin");
  const [tab, setTab] = useTabParam(ORG_TABS, "overview");
  const admin = role === "admin";
  const shown = !admin && tab === "permissions" ? "overview" : tab;
  const [on, setOn] = useState(true);
  return (
    <DetailPage
      header={{
        path: [
          { label: "Beta Labs", href: "/dev/ui" },
          { label: "个性化", href: "#" },
          { label: "插件", href: "#" },
          { label: "Slack" },
        ],
        avatar: <ObjectMark size={40} text="Slack" image={null} />,
        title: "Slack",
        count: "0.1.0-rc.20",
        notice: <RoleNote role={role} view="插件包" />,
      }}
      tabs={{
        label: "插件",
        items: [
          { id: "overview", label: "概览" },
          { id: "components", label: "组件", count: 4 },
          ...(admin ? [{ id: "permissions", label: "权限" }] : []),
        ],
        value: shown,
        onChange: setTab,
      }}
    >
      {shown === "overview" ? (
        <Stack gap={24}>
          <FormSection
            id="plugin-status"
            layout={STACKED}
            title="插件状态"
            description="本组织是否安装这个插件：它的扩展、技能和模板一起启用。"
          >
            {admin ? (
              <Stack gap={8}>
                <SwitchField label="在本组织启用 Slack" checked={on} onChange={setOn} />
                <Text variant="small" tone="muted">
                  {"扩展的开关和本组织的配置在扩展页。"}
                  <TextLink href={orgExtHref(role)}>打开扩展页</TextLink>
                </Text>
              </Stack>
            ) : (
              <Stack gap={8}>
                <StatusMark status="success" label="本组织已启用" />
                <Text variant="small" tone="muted">
                  由组织管理员管理。你可以把自己的智能体接入 Slack 渠道。
                </Text>
              </Stack>
            )}
          </FormSection>
          <FormSection id="plugin-details" layout={STACKED} title="详情">
            <PackageFacts org />
          </FormSection>
        </Stack>
      ) : shown === "components" ? (
        <ComponentsTab extHref={orgExtHref(role)} extState="本组织已启用 · 2 个渠道连接" />
      ) : (
        <PermissionsTab org />
      )}
    </DetailPage>
  );
}

// ---------- the org's extension page ----------

function OrgExtensionPage() {
  const role = useParam("role", ROLES, "admin");
  const admin = role === "admin";
  const [on, setOn] = useState(true);
  const [mode, setMode] = useState("own");
  return (
    <DetailPage
      header={{
        path: [
          { label: "Beta Labs", href: "/dev/ui" },
          { label: "个性化", href: "#" },
          { label: "插件", href: "#" },
          { label: "Slack", href: orgPluginHref(role) },
          { label: "扩展" },
        ],
        avatar: <ObjectMark size={40} text="Slack" image={null} />,
        title: "Slack",
        status: <Badge>扩展</Badge>,
        description: "插件包 Slack 中的扩展",
        notice: <RoleNote role={role} view="扩展页" />,
      }}
    >
      <FormSection
        id="extension-status"
        layout={STACKED}
        title="扩展状态"
        description="本组织是否使用 Slack 扩展：渠道 · 登录 · 通讯录。"
      >
        <Stack gap={12}>
          {admin ? (
            <SwitchField label="在本组织启用 Slack 扩展" checked={on} onChange={setOn} />
          ) : (
            <StatusMark status="success" label="本组织已启用" />
          )}
          <KeyValue
            keyWidth="10ch"
            rows={[
              { k: "版本", v: "0.1.0-rc.20", mono: true },
              { k: "插件包", v: <TextLink href={orgPluginHref(role)}>Slack</TextLink> },
            ]}
          />
          {admin && (
            <Text variant="small" tone="muted">
              停用后本组织不能用 Slack 机器人，也不再同步通讯录。插件仍然安装，配置会保留。
            </Text>
          )}
        </Stack>
      </FormSection>
      <FormSection
        id="capability-channel"
        layout={STACKED}
        title="渠道"
        marks={<StatusMark status="success" label="2 个连接运行中" />}
        description="让成员在 Slack 里和智能体对话。每个连接是一个 Slack 机器人，绑定一个智能体。"
      >
        <Stack gap={12}>
          <ItemList
            label="渠道连接"
            rows={[
              {
                id: "a",
                title: "客服机器人",
                meta: "绑定「客服助手」",
                status: { label: "运行中" },
                href: "#",
              },
              {
                id: "b",
                title: "研发机器人",
                meta: "绑定「研发助手」",
                status: { label: "运行中" },
                href: "#",
              },
            ]}
          />
          <Stack direction="row" gap={8} wrap>
            <LinkButton href="#">{admin ? "新建 Slack 连接" : "接入我的智能体"}</LinkButton>
            <LinkButton href="#" variant="secondary">
              打开渠道页
            </LinkButton>
          </Stack>
        </Stack>
      </FormSection>
      <FormSection
        id="capability-identity-source"
        layout={STACKED}
        title="登录"
        marks={<StatusMark status="success" label="已在登录页显示" />}
        description="成员可以用 Slack 账号登录。登录由平台设置，组织没有登录配置。"
      >
        <Text variant="prose" tone="muted">
          用 Slack 登录后，按工作区和邮箱绑定到自己的账号。
        </Text>
      </FormSection>
      <FormSection
        id="capability-directory"
        layout={STACKED}
        title="通讯录"
        marks={
          admin ? (
            <StatusMark status="failed" label="同步失败" />
          ) : (
            <StatusMark status="success" label="已开启" />
          )
        }
        description="每小时把 Slack 工作区成员同步为本组织成员。"
      >
        {admin ? (
          <Stack gap={16}>
            <Callout tone="fail" action={{ label: "立即同步", onSelect: noop }}>
              12-05 13:00 同步失败：Slack 拒绝了机器人令牌（invalid_auth）。本轮没有移除任何人。
            </Callout>
            <KeyValue
              keyWidth="10ch"
              rows={[
                { k: "上次成功", v: "12-04 18:00 · 新增 2 人" },
                { k: "通讯录成员", v: "41 人" },
              ]}
            />
            <Subsection title="通讯录配置" description="本组织的值替代平台默认值，只影响本组织。">
              <RadioGroup
                label="通讯录配置"
                value={mode}
                onChange={setMode}
                options={[
                  { value: "platform", label: "跟随平台", description: "工作区 T0123ABCD" },
                  { value: "own", label: "使用本组织的值", description: "12-01 保存" },
                ]}
              />
              <FieldInput f={{ key: "teamId", label: "工作区 ID", value: "T0BETA42" }} />
              <FieldInput f={{ key: "botToken", label: "机器人令牌", secret: true }} />
              <SaveRow />
            </Subsection>
          </Stack>
        ) : (
          <Text variant="prose" tone="muted">
            你的账号由通讯录加入本组织。同步由组织管理员管理。
          </Text>
        )}
      </FormSection>
      <DetailsSection e={SLACK} org={role} />
    </DetailPage>
  );
}

// ---------- index ----------

function IndexPage() {
  const link = (href: string, label: string, note: string) => (
    <Stack key={href} gap={4}>
      <Text>
        <TextLink href={href}>{label}</TextLink>
      </Text>
      <Text variant="small" tone="muted">
        {note}
      </Text>
    </Stack>
  );
  return (
    <Card title={<Text variant="h1">#55 插件包与扩展分开 · 原型</Text>}>
      <Stack gap={12}>
        {link(platformPluginHref(), "平台 · 插件包 Slack", "组件 · 权限 · 版本 · 范围")}
        {EXT_KEYS.map((k) =>
          link(
            platformExtHref(k),
            `平台 · 扩展 ${EXTS[k].label}`,
            `同一骨架：${EXTS[k].provides.join(", ") || "无扩展点"} · ${EXTS[k].fields.length} 个字段`,
          ),
        )}
        {link(`${BASE}platform-models`, "平台 · 模型 → 模型服务 Sheet → 扩展页", "入口")}
        {link(orgPluginHref("admin"), "组织 · 插件包（组织管理员）", "")}
        {link(orgPluginHref("member"), "组织 · 插件包（成员，只读）", "")}
        {link(orgExtHref("admin"), "组织 · 扩展（组织管理员）", "")}
        {link(orgExtHref("member"), "组织 · 扩展（成员，只读）", "")}
      </Stack>
    </Card>
  );
}

// ---------- shell ----------

function PlatformExtensionRoute() {
  const k = useParam("ext", EXT_KEYS, "slack");
  return <PlatformExtensionPage key={k} k={k} />;
}

export function PackagePrototypeCatalog({ view }: { view: PackagePrototypeView }) {
  const platform = view.startsWith("platform-");
  const { onOpenCommands: _, ...sidebar } = sidebarProps(
    platform
      ? { active: view === "platform-models" ? "models" : "plugins", context: "admin" }
      : { active: "plugins" },
    (id) => NAV.find((p) => p.id === id)?.href ?? "#",
  );
  return (
    <AppShell sidebar={sidebar} commands={COMMANDS}>
      <PageLevelContext.Provider
        value={view === "platform-models" || view === "index" ? "first" : "deeper"}
      >
        {view === "index" ? (
          <IndexPage />
        ) : view === "platform-plugin" ? (
          <PlatformPluginPage />
        ) : view === "platform-extension" ? (
          <PlatformExtensionRoute />
        ) : view === "platform-models" ? (
          <PlatformModelsPage />
        ) : view === "org-plugin" ? (
          <OrgPluginPage />
        ) : (
          <OrgExtensionPage />
        )}
      </PageLevelContext.Provider>
    </AppShell>
  );
}
