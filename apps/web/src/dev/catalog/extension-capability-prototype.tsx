"use client";

import {
  AppShell,
  Button,
  Callout,
  CopyField,
  DetailPage,
  Disclosure,
  Field,
  FormPage,
  FormSection,
  Input,
  ItemList,
  KeyValue,
  LinkButton,
  ObjectMark,
  PageLevelContext,
  RadioGroup,
  Repeater,
  Sheet,
  Stack,
  StatusMark,
  Subsection,
  SwitchField,
  Text,
  Textarea,
  TextLink,
} from "@capybara-hq/design";
import { type ReactNode, useState } from "react";
import { ADMIN_PAGES as NAV } from "../../components/admin-nav";
import { COMMANDS } from "./fixtures";
import { sidebarProps } from "./shell-fixture";

/**
 * `/dev/ui/pages/proto-extension-<view>`: the prototype of acceptance item #46 (design
 * `docs/superpowers/specs/2026-12-04-multi-capability-extension-page-design.md`): a
 * multi-capability extension (Slack: channel@1, identity-source@1, directory@1) on one page split
 * by capability, drawn only from `@capybara-hq/design` with fake data.
 *
 * - `slack-page`: the super admin's Extension tab of the Slack plugin.
 * - `slack-org`: the org admin's Extension tab (an org whose directory sync failed).
 * - `slack-sheet`: deployment settings › login methods with one method's capability Sheet open.
 *
 * Not a shipped page: no kernel, no plugin, no visual spec.
 */
export type ExtensionPrototypeView = "slack-page" | "slack-org" | "slack-sheet";

const noop = () => {};
const PAGE_HREF = "/dev/ui/pages/proto-extension-slack-page";
/** No image: the mark draws the initial (the fixture loads nothing from the network). */
const ICON = null;
const VERSION = "0.1.0-rc.20";

// ---------- shared pieces ----------

/** A secret that is set: the disabled input with the config form's replace / clear actions. */
function SecretSet({ label, help }: { label: string; help?: string }) {
  return (
    <Stack gap={8}>
      <Field label={label} {...(help !== undefined && { help })}>
        <Input type="password" value="" placeholder="已设置" disabled onChange={noop} />
      </Field>
      <Stack direction="row" gap={8}>
        <Button density="dense">替换</Button>
        <Button density="dense" variant="danger">
          清除
        </Button>
      </Stack>
    </Stack>
  );
}

/** A section's save row (the deployment config's save, scoped to the section's fields). */
function SaveRow({ note }: { note: string }) {
  return (
    <Stack direction="row" gap={12} align="center">
      <Text variant="small" tone="muted">
        {note}
      </Text>
      <Button variant="primary" disabled>
        保存
      </Button>
    </Stack>
  );
}

/** "Where it is used" lines: a muted sentence, then its links. */
function UsedIn({ text, links }: { text: string; links: { label: string; href: string }[] }) {
  return (
    <Stack gap={4}>
      <Text variant="prose" tone="muted">
        {text}
      </Text>
      <Stack direction="row" gap={16} wrap>
        {links.map((l) => (
          <Text key={l.label}>
            <TextLink href={l.href}>{l.label}</TextLink>
          </Text>
        ))}
      </Stack>
    </Stack>
  );
}

// ---------- the platform page ----------

type Replica = { id: string; state: "ok" | "failed"; reason: string; heartbeat: string };
const REPLICAS: Replica[] = [
  { id: "api-7f9c", state: "ok", reason: "—", heartbeat: "8 秒前" },
  { id: "gateway-1", state: "ok", reason: "—", heartbeat: "5 秒前" },
  {
    id: "gateway-2",
    state: "failed",
    reason: "连接 slack.com 超时（仍在提供 0.1.0-rc.19）",
    heartbeat: "12 秒前",
  },
];

type DirectoryOrg = {
  org: string;
  config: string;
  last: string;
  people: string;
  state: "success" | "failed" | "partial" | "unset";
  note?: string;
};
const DIRECTORY_ORGS: DirectoryOrg[] = [
  {
    org: "Acme",
    config: "跟随平台",
    last: "12-05 13:00",
    people: "128",
    state: "success",
  },
  {
    org: "Beta Labs",
    config: "本组织的值 · 12-01 起",
    last: "12-05 13:00",
    people: "41",
    state: "failed",
    note: "Slack 拒绝了机器人令牌（invalid_auth）",
  },
  {
    org: "研发中心",
    config: "跟随平台",
    last: "12-05 13:01",
    people: "64",
    state: "partial",
    note: "移除人数过多，本轮未移除任何人",
  },
  { org: "Gamma", config: "本组织的值 · 未填写", last: "—", people: "—", state: "unset" },
];

/** Running state: the deployment switch, the running state, then the replicas (open: one failed). */
function PlatformStatusSection() {
  const [on, setOn] = useState(true);
  return (
    <FormSection
      id="extension-status"
      title="运行状态"
      description="平台是否运行 Slack。停用后，三项能力在所有组织都停止。"
    >
      <Stack gap={12}>
        <SwitchField label="在平台运行 Slack" checked={on} onChange={setOn} />
        <KeyValue
          keyWidth="10ch"
          rows={[
            { k: "状态", v: <StatusMark status="waiting" label="部分副本失败" /> },
            { k: "副本", v: "2 / 3 正常" },
            { k: "版本", v: VERSION, mono: true },
          ]}
        />
        <Disclosure summary="各副本状态" defaultOpen>
          <ItemList
            label="各副本状态"
            rows={REPLICAS.map((r) => ({
              id: r.id,
              title: r.id,
              meta: r.state === "ok" ? `心跳 ${r.heartbeat}` : `${r.reason} · 心跳 ${r.heartbeat}`,
              status:
                r.state === "ok" ? { label: "运行中" } : { label: "失败", tone: "fail" as const },
            }))}
          />
        </Disclosure>
        <Stack direction="row" gap={8}>
          <LinkButton href="#">升级</LinkButton>
        </Stack>
        <Text variant="small" tone="muted">
          停用后才能卸载。
        </Text>
      </Stack>
    </FormSection>
  );
}

/** Channels: no deployment fields; the connections live on each org's channels page. */
function PlatformChannelSection() {
  return (
    <FormSection
      id="capability-channel"
      title="渠道"
      marks={<StatusMark status="failed" label="1 个连接出错" />}
      description="让成员在 Slack 里和智能体对话。机器人令牌按连接填写，在各组织的「渠道」页创建。"
    >
      <Stack gap={16}>
        <KeyValue
          keyWidth="10ch"
          rows={[
            { k: "渠道连接", v: "5 个，分布在 3 个组织" },
            { k: "出错", v: "Beta Labs · 客服机器人：机器人令牌已撤销" },
          ]}
        />
        <UsedIn
          text="这里没有渠道的部署配置：每个组织在自己的「渠道」页新建 Slack 连接并绑定智能体。"
          links={[
            { label: "在当前组织新建 Slack 连接", href: "#" },
            { label: "Slack 应用配置指南", href: "#" },
          ]}
        />
      </Stack>
    </FormSection>
  );
}

/** Sign-in: the login switch and settings, the platform-only login fields, the callback URL. */
function PlatformLoginSection() {
  const [show, setShow] = useState(true);
  const [signUp, setSignUp] = useState("link");
  return (
    <FormSection
      id="capability-identity-source"
      title="登录"
      marks={<StatusMark status="success" label="已在登录页显示" />}
      description="成员用 Slack 账号登录。登录发生在进入组织之前，这些设置只属于平台，组织看不到。"
    >
      <Stack gap={16}>
        <SwitchField label="在登录页显示" checked={show} onChange={setShow} />
        <Field label="客户端 ID">
          <Input value="1234567890.9876543210" onChange={noop} />
        </Field>
        <SecretSet label="客户端密钥" />
        <RadioGroup
          label="未绑定的账号"
          value={signUp}
          onChange={setSignUp}
          options={[
            {
              value: "link",
              label: "去绑定页（推荐）",
              description: "用户名和密码登录后，把这个外部账号绑定到已有账号。",
            },
            {
              value: "create",
              label: "自动注册新账号",
              description: "新账号不属于任何组织，由邀请或通讯录同步加入组织。",
            },
          ]}
        />
        <Field
          label="可信租户（Slack 工作区）"
          help="每行一个。可信租户里邮箱已验证的外部账号，会直接绑定到同邮箱的已有账号。"
        >
          <Textarea rows={2} defaultValue="T0123ABCD" />
        </Field>
        <CopyField
          label="回调地址"
          value="https://capybara.example.com/api/v1/auth/sso/slack/callback"
          help="在 Slack 应用的 OAuth & Permissions 里登记这个地址。"
        />
        <Disclosure summary="高级：OpenID 地址">
          <Field label="OpenID 地址" help="只在测试或经代理访问时修改。">
            <Input value="https://slack.com/" onChange={noop} />
          </Field>
        </Disclosure>
        <SaveRow note="保存后扩展会重新加载（约 30 秒）" />
        <UsedIn
          text="登录页上各登录方式的顺序在部署设置里调整。"
          links={[
            { label: "部署设置：登录方式", href: "#" },
            { label: "Sign in with Slack 配置指南", href: "#" },
          ]}
        />
      </Stack>
    </FormSection>
  );
}

/** Directory: the platform default (org-overridable), then the orgs whose sync needs attention. */
function PlatformDirectorySection() {
  return (
    <FormSection
      id="capability-directory"
      title="通讯录"
      marks={<StatusMark status="failed" label="1 个组织同步失败" />}
      description="每小时把 Slack 工作区成员同步为组织成员。组织可以保存自己的工作区和令牌；没保存的组织跟随这里的值。"
    >
      <Stack gap={16}>
        <Subsection title="平台默认值" description="组织可覆盖。只用机器人收发消息的组织不必填写。">
          <Field label="工作区 ID" help="Slack 工作区的 team id（T…）">
            <Input value="T0123ABCD" onChange={noop} />
          </Field>
          <SecretSet label="机器人令牌" help="仅用于成员同步；聊天用的令牌在渠道连接里填。" />
          <SaveRow note="立即生效" />
        </Subsection>
        <Subsection
          title="各组织的同步"
          description="启用了 Slack 的组织里，上次同步失败或没有完成的。同步由各组织管理员在组织里发起。"
        >
          <Text variant="small" tone="muted">
            4 个组织 · 2 个正常 · 1 个失败 · 共 233 人 · 下次同步约 14:00
          </Text>
          <ItemList
            label="需要处理的组织"
            rows={DIRECTORY_ORGS.filter((o) => o.state === "failed" || o.state === "partial").map(
              (o) => ({
                id: o.org,
                title: o.org,
                href: "#",
                meta: `${o.config} · ${o.people} 人 · ${o.last} · ${o.note ?? ""}`,
                status:
                  o.state === "failed"
                    ? { label: "失败", tone: "fail" as const }
                    : { label: "部分完成" },
              }),
            )}
          />
          <Text>
            <TextLink href="#">在「组织」标签页查看每个组织的同步</TextLink>
          </Text>
        </Subsection>
      </Stack>
    </FormSection>
  );
}

/** Shared settings: fields several capabilities read (Slack's Web API root). */
function PlatformSharedSection() {
  return (
    <FormSection
      id="capability-shared"
      title="共用设置"
      description="渠道和通讯录都会用到。只在测试或经代理访问 Slack 时修改。"
    >
      <Stack gap={16}>
        <Field label="API 地址" help="仅平台 · 修改后扩展会重新加载">
          <Input value="https://slack.com/api/" onChange={noop} />
        </Field>
        <SaveRow note="保存后扩展会重新加载（约 30 秒）" />
      </Stack>
    </FormSection>
  );
}

/** Extension details: the facts, a section like the others. */
function DetailsSection() {
  return (
    <FormSection id="extension-details" title="扩展详情">
      <KeyValue
        keyWidth="10ch"
        rows={[
          { k: "能力", v: "渠道 · 登录 · 通讯录" },
          {
            k: "权限",
            v: (
              <Stack gap={4}>
                <Text tone="muted">0.1.0-rc.20 于 12-03 10:12 批准（导入时）</Text>
                <Text>
                  <TextLink href="#">网络：slack.com 等 3 个主机 · 配置检查 3 项</TextLink>
                </Text>
              </Stack>
            ),
          },
          { k: "来源", v: "官方市场" },
          { k: "扩展", v: "slack", mono: true },
          { k: "包摘要", v: "9f2c41d0a7be33e1", mono: true },
        ]}
      />
    </FormSection>
  );
}

function SlackPlatformPage() {
  const [tab, setTab] = useState("extension");
  return (
    <DetailPage
      header={{
        path: [
          { label: "平台", href: "/dev/ui" },
          { label: "插件", href: "#" },
          { label: "Slack" },
        ],
        avatar: <ObjectMark size={40} text="Slack" image={ICON} />,
        title: "Slack",
        count: VERSION,
        actions: [
          { label: "设置范围", variant: "secondary", onSelect: noop },
          { menu: [{ label: "删除", onSelect: noop, danger: true }], label: "更多" },
        ],
      }}
      tabs={{
        label: "插件",
        items: [
          { id: "components", label: "组件", count: 3 },
          { id: "extension", label: "扩展" },
          { id: "orgs", label: "组织" },
          { id: "versions", label: "版本" },
        ],
        value: tab,
        onChange: setTab,
      }}
    >
      <PlatformStatusSection />
      <PlatformChannelSection />
      <PlatformLoginSection />
      <PlatformDirectorySection />
      <PlatformSharedSection />
      <DetailsSection />
    </DetailPage>
  );
}

// ---------- the org admin's Extension tab ----------

function OrgStatusSection() {
  const [on, setOn] = useState(true);
  return (
    <FormSection
      id="extension-status"
      title="扩展状态"
      description="本组织是否使用 Slack 扩展：渠道 · 登录 · 通讯录。"
    >
      <Stack gap={12}>
        <SwitchField label="在本组织启用 Slack" checked={on} onChange={setOn} />
        <Text variant="small" tone="muted">
          停用后本组织不能用 Slack 机器人，也不再同步通讯录。插件仍然安装，配置会保留。
        </Text>
      </Stack>
    </FormSection>
  );
}

function OrgChannelSection() {
  return (
    <FormSection
      id="capability-channel"
      title="渠道"
      marks={<StatusMark status="success" label="2 个连接运行中" />}
      description="让成员在 Slack 里和智能体对话。每个连接是一个 Slack 机器人，绑定一个智能体。"
    >
      <Stack gap={12}>
        <KeyValue
          keyWidth="10ch"
          rows={[
            { k: "客服机器人", v: "绑定「客服助手」· 运行中" },
            { k: "研发机器人", v: "绑定「研发助手」· 运行中" },
          ]}
        />
        <Stack direction="row" gap={8} wrap>
          <LinkButton href="#">新建 Slack 连接</LinkButton>
          <LinkButton href="#" variant="secondary">
            打开渠道页
          </LinkButton>
        </Stack>
      </Stack>
    </FormSection>
  );
}

function OrgLoginSection() {
  return (
    <FormSection
      id="capability-identity-source"
      title="登录"
      marks={<StatusMark status="success" label="已在登录页显示" />}
      description="成员可以用 Slack 账号登录。登录由平台的超级管理员设置，组织没有登录配置。"
    >
      <Text variant="prose" tone="muted">
        本组织的成员用 Slack 登录后，按工作区和邮箱绑定到自己的账号。
      </Text>
    </FormSection>
  );
}

function OrgDirectorySection() {
  const [mode, setMode] = useState("own");
  return (
    <FormSection
      id="capability-directory"
      title="通讯录"
      marks={<StatusMark status="failed" label="同步失败" />}
      description="每小时把 Slack 工作区成员同步为本组织成员；只增删由通讯录加入的成员。"
    >
      <Stack gap={16}>
        <Callout tone="fail" action={{ label: "立即同步", onSelect: noop }}>
          <Stack gap={4}>
            <Text>12-05 13:00 同步失败：Slack 拒绝了机器人令牌（invalid_auth）。</Text>
            <Text variant="small" tone="muted">
              检查本组织保存的机器人令牌，或改回跟随平台。本轮没有移除任何人。
            </Text>
          </Stack>
        </Callout>
        <KeyValue
          keyWidth="10ch"
          rows={[
            { k: "上次成功", v: "12-04 18:00 · 新增 2 人 · 移除 0 人" },
            { k: "通讯录成员", v: "41 人" },
            { k: "下次同步", v: "约 14:00" },
          ]}
        />
        <Disclosure summary="原始信息">
          <Text variant="small" tone="muted" pre>
            {'users.list → {"ok":false,"error":"invalid_auth"}\nattempt 1 of 1 · 13:00:04'}
          </Text>
        </Disclosure>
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
          <Field label="工作区 ID">
            <Input value="T0BETA42" onChange={noop} />
          </Field>
          <SecretSet label="机器人令牌" help="仅用于成员同步；聊天用的令牌在渠道连接里填。" />
          <SaveRow note="立即生效" />
        </Subsection>
      </Stack>
    </FormSection>
  );
}

function OrgDetailsSection() {
  return (
    <FormSection id="extension-details" title="扩展详情">
      <KeyValue
        keyWidth="10ch"
        rows={[
          { k: "能力", v: "渠道 · 登录 · 通讯录" },
          {
            k: "权限",
            v: <TextLink href="#">网络：slack.com 等 3 个主机 · 配置检查 3 项</TextLink>,
          },
          { k: "可用范围", v: "所有组织" },
          { k: "扩展", v: "slack", mono: true },
          { k: "版本", v: VERSION, mono: true },
        ]}
      />
    </FormSection>
  );
}

function SlackOrgPage() {
  const [tab, setTab] = useState("extension");
  return (
    <DetailPage
      header={{
        path: [
          { label: "Beta Labs", href: "/dev/ui" },
          { label: "插件", href: "#" },
          { label: "Slack" },
        ],
        avatar: <ObjectMark size={40} text="Slack" image={ICON} />,
        title: "Slack",
        count: VERSION,
      }}
      tabs={{
        label: "插件",
        items: [
          { id: "overview", label: "概览" },
          { id: "extension", label: "扩展" },
        ],
        value: tab,
        onChange: setTab,
      }}
    >
      <OrgStatusSection />
      <OrgChannelSection />
      <OrgLoginSection />
      <OrgDirectorySection />
      <OrgDetailsSection />
    </DetailPage>
  );
}

// ---------- deployment settings › login methods with the capability Sheet ----------

function LoginMethodsSection({ onOpen }: { onOpen(plugin: string): void }) {
  const methods = [
    { key: "slack", label: "Slack", state: "已显示" },
    { key: "google", label: "Google", state: "已显示" },
  ];
  return (
    <FormSection
      id="login-methods"
      title="登录方式"
      description="登录页按这个顺序显示第三方登录。点一种方式查看和修改它的登录设置。"
    >
      <Stack gap={16}>
        <Repeater
          label="登录页上的顺序"
          variant="rows"
          items={methods.map((m) => ({
            key: m.key,
            title: m.label,
            body: (
              <Stack direction="row" gap={8} align="center">
                <Button density="dense" variant="ghost" onClick={() => onOpen(m.key)}>
                  {m.label}
                </Button>
                <Text variant="small" tone="muted">
                  {m.state}
                </Text>
              </Stack>
            ),
          }))}
          onMove={noop}
        />
        <Stack gap={8}>
          <Text variant="small" tone="muted">
            未在登录页显示
          </Text>
          <Stack direction="row" gap={8} align="center">
            <Button density="dense" variant="ghost" onClick={() => onOpen("lark")}>
              飞书
            </Button>
            <Text variant="small" tone="muted">
              待配置
            </Text>
          </Stack>
        </Stack>
      </Stack>
    </FormSection>
  );
}

function SimpleSection({
  id,
  title,
  description,
  children,
}: {
  id: string;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <FormSection id={id} title={title} description={description}>
      {children}
    </FormSection>
  );
}

function LoginSheet({ onClose }: { onClose(): void }) {
  const [show, setShow] = useState(true);
  const [signUp, setSignUp] = useState("link");
  return (
    <Sheet
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="Slack"
      mark={{ text: "Slack", image: ICON }}
      meta={`登录 · ${VERSION}`}
      width={720}
      openHref={`${PAGE_HREF}#capability-identity-source`}
      footer={
        <Stack direction="row" gap={12} align="center">
          <Text variant="small" tone="muted">
            保存后扩展会重新加载（约 30 秒）
          </Text>
          <Button variant="primary" disabled>
            保存
          </Button>
        </Stack>
      }
    >
      <Stack gap={16}>
        <Stack direction="row" gap={8} align="center">
          <StatusMark status="success" label="运行中" />
          <Text variant="small" tone="muted">
            Slack 还提供渠道和通讯录，在扩展页查看全部。
          </Text>
        </Stack>
        <Subsection title="登录" variant="divided">
          <SwitchField label="在登录页显示" checked={show} onChange={setShow} />
          <RadioGroup
            label="未绑定的账号"
            value={signUp}
            onChange={setSignUp}
            options={[
              {
                value: "link",
                label: "去绑定页（推荐）",
                description: "用户名和密码登录后，把这个外部账号绑定到已有账号。",
              },
              {
                value: "create",
                label: "自动注册新账号",
                description: "新账号不属于任何组织，由邀请或通讯录同步加入组织。",
              },
            ]}
          />
          <Field label="可信租户（Slack 工作区）" help="每行一个。">
            <Textarea rows={2} defaultValue="T0123ABCD" />
          </Field>
        </Subsection>
        <Subsection title="登录配置" description="仅平台，组织看不到。" variant="divided">
          <Field label="客户端 ID">
            <Input value="1234567890.9876543210" onChange={noop} />
          </Field>
          <SecretSet label="客户端密钥" />
          <CopyField
            label="回调地址"
            value="https://capybara.example.com/api/v1/auth/sso/slack/callback"
            help="在 Slack 应用的 OAuth & Permissions 里登记这个地址。"
          />
        </Subsection>
        <Text>
          <TextLink href={`${PAGE_HREF}#capability-identity-source`}>打开 Slack 扩展页</TextLink>
        </Text>
      </Stack>
    </Sheet>
  );
}

function SettingsWithLoginSheet() {
  const [open, setOpen] = useState<string | null>("slack");
  const [orgs, setOrgs] = useState("admins");
  return (
    <>
      <FormPage
        header={{
          path: [{ label: "平台", href: "/dev/ui" }, { label: "部署设置" }],
          title: "部署设置",
        }}
        actionRow={{
          cancel: { label: "取消", onSelect: noop },
          primary: { label: "保存", onSelect: noop },
        }}
      >
        <SimpleSection id="org-creation" title="组织创建" description="谁能创建新组织。">
          <RadioGroup
            label="组织创建"
            value={orgs}
            onChange={setOrgs}
            options={[
              { value: "admins", label: "只有超级管理员" },
              { value: "anyone", label: "任何账号" },
            ]}
          />
        </SimpleSection>
        <LoginMethodsSection onOpen={setOpen} />
        <SimpleSection id="currency" title="价格币种" description="模型价格和用量报表的币种。">
          <Field label="币种">
            <Input value="CNY" onChange={noop} />
          </Field>
        </SimpleSection>
      </FormPage>
      {open !== null && <LoginSheet onClose={() => setOpen(null)} />}
    </>
  );
}

// ---------- shell ----------

export function ExtensionPrototypeCatalog({ view }: { view: ExtensionPrototypeView }) {
  const { onOpenCommands: _, ...sidebar } = sidebarProps(
    view === "slack-org"
      ? { active: "plugins" }
      : { active: view === "slack-sheet" ? "settings" : "plugins", context: "admin" },
    (id) => NAV.find((p) => p.id === id)?.href ?? "#",
  );
  return (
    <AppShell sidebar={sidebar} commands={COMMANDS}>
      <PageLevelContext.Provider value="deeper">
        {view === "slack-page" ? (
          <SlackPlatformPage />
        ) : view === "slack-org" ? (
          <SlackOrgPage />
        ) : (
          <SettingsWithLoginSheet />
        )}
      </PageLevelContext.Provider>
    </AppShell>
  );
}
