"use client";

import {
  ActionRow,
  AppShell,
  AVATAR_PRESET_IDS,
  AVATAR_SIZES,
  Avatar,
  AvatarPicker,
  Button,
  CellTitle,
  type Column,
  ContentSection,
  DangerZone,
  DangerZoneItem,
  DataTable,
  DesignProvider,
  ErrorDetail,
  Field,
  type FieldShape,
  FilePicker,
  FilterChip,
  FormPage,
  FormSection,
  Grid,
  type HeaderAction,
  Icon,
  IconButton,
  IconGallery,
  type IconName,
  Input,
  type LinkComponent,
  ListPage,
  ObjectList,
  ObjectRow,
  PageHeader,
  PersonName,
  SecretReveal,
  Segmented,
  Select,
  SIZES,
  Sidebar,
  SkeletonBox,
  SkeletonGroup,
  SkeletonText,
  Stack,
  StatCards,
  StatusPage,
  SwitchField,
  SwitchList,
  Text,
  Textarea,
  TitleBar,
  useDesignLocale,
} from "@capybara-hq/design";
import {
  CONNECTOR_STATUS_LABEL,
  type FixtureConnectorRow,
  type FixtureFormField,
  FORM_PAGE_FIXTURE,
  LIST_PAGE_FIXTURE,
  LONG_MODELS_FIXTURE,
  PAGE_HEADER_FIXTURE,
  PAGED_TABLE_FIXTURE,
  PERSON_AVATAR_FIXTURE,
  SELECT_FIXTURE,
  SELECT_GROUPS_FIXTURE,
  SELECT_PERSON_FIXTURE,
  TABLE_HOVER_ROW,
  TABLE_SELECTED_ROW,
  THEME_AVATAR_FIXTURES,
} from "@capybara-hq/design/fixtures";
import { createContext, type ReactNode, useContext } from "react";
import { usePageScheme } from "../../components/ThemePicker";
import { AVATAR_STACK_BLOCKS } from "./avatar-stack-blocks";
import { BOARD_BLOCKS } from "./board-blocks";
import { BOX_BLOCKS } from "./box-blocks";
import { BRAND_REFERENCE_BLOCKS } from "./brand-blocks";
import { CARD_GRID_BLOCKS } from "./card-grid-blocks";
import { COMPOSER_EDITOR_BLOCKS } from "./composer-editor-blocks";
import { CONFIG_FORM_BLOCKS } from "./config-form-blocks";
import { CONVERSATION_BLOCKS } from "./conversation-blocks";
import { CONVERSATION_PAGE_BLOCKS } from "./conversation-page-blocks";
import { DEVICE_BLOCKS } from "./device-blocks";
import { COMMANDS } from "./fixtures";
import { headRhythmBlocks } from "./head-rhythm-blocks";
import { SHEET_BLOCKS } from "./overlays";
import { OVERVIEW_SECTION_BLOCKS } from "./overview-section-blocks";
import { PRINCIPAL_PICKER_BLOCKS } from "./principal-picker-blocks";
import { RefBlock } from "./ref-block";
import { SCHEDULE_CALENDAR_BLOCKS } from "./schedule-calendar-blocks";
import { SHARE_BLOCKS } from "./share-blocks";
import { type SidebarFixture, sidebarProps } from "./shell-fixture";
import { listLoadingBlocks, TEMPLATE_LOADING_BLOCKS } from "./template-loading-blocks";
import { listDetailBlocks } from "./templates/inbox";
import { libraryBlocks } from "./templates/library";
import { THEME_SWATCH_BLOCKS } from "./theme-swatch-blocks";
import { TOUCH_BLOCKS } from "./touch-blocks";
import { TREND_CHART_BLOCKS } from "./trend-chart-blocks";

// The /dev/ui side of the reference set (docs/design/reference/src): one RefBlock per state, with
// the reference block's id, box and fixture copy. Pseudo-states are forced by the Playwright specs.

const LIST = SIZES.layout.content;
const noop = () => {};
const LP = [{ label: "capybara", href: "/" }, { label: "connectors" }];

// ── Button ──────────────────────────────────────────────────────────────────

function ButtonRow({ density, disabled }: { density?: "dense" | "prominent"; disabled?: boolean }) {
  const d = density ? { density } : {};
  const icon = density === "dense" ? 14 : 16;
  return (
    <Stack direction="row" gap={12} align="center" wrap>
      <Button variant="primary" disabled={disabled} {...d}>
        新建智能体
      </Button>
      <Button variant="secondary" disabled={disabled} {...d}>
        部署
      </Button>
      <Button variant="default" disabled={disabled} {...d}>
        导出
      </Button>
      <Button variant="ghost" disabled={disabled} {...d}>
        取消
      </Button>
      <Button variant="danger" disabled={disabled} {...d}>
        删除
      </Button>
      <Button variant="default" disabled={disabled} {...d}>
        <Icon name="plus" size={14} />
        添加
      </Button>
      <IconButton
        variant="default"
        label="更多操作"
        icon={<Icon name="more-horizontal" size={icon} />}
        disabled={disabled}
        {...d}
      />
    </Stack>
  );
}

function buttonBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="button-default-step" width={720} pad>
        <ButtonRow />
      </RefBlock>
      <RefBlock id="button-dense-step" width={720} pad>
        <ButtonRow density="dense" />
      </RefBlock>
      <RefBlock id="button-prominent-step" width={720} pad>
        <ButtonRow density="prominent" />
      </RefBlock>
      <RefBlock id="button-hover" width={720} pad force={{ pseudo: ["hover"], selector: "button" }}>
        <ButtonRow />
      </RefBlock>
      <RefBlock
        id="button-focus"
        width={720}
        pad
        force={{ pseudo: ["focus", "focus-visible"], selector: "button" }}
      >
        <Stack direction="row" gap={12} align="center" wrap>
          <Button variant="primary">新建智能体</Button>
          <Button variant="default">导出</Button>
          <IconButton variant="default" label="更多操作" icon={<Icon name="more-horizontal" />} />
        </Stack>
      </RefBlock>
      <RefBlock id="button-disabled" width={720} pad>
        <ButtonRow disabled />
      </RefBlock>
      <RefBlock id="button-loading" width={720} pad>
        <Stack direction="row" gap={12} align="center" wrap>
          <Button variant="primary" loading>
            保存中
          </Button>
          <Button variant="default" loading>
            保存中
          </Button>
        </Stack>
      </RefBlock>
    </>
  );
}

// ── Input ───────────────────────────────────────────────────────────────────

function NameField({
  value,
  error,
  disabled,
}: {
  value: string;
  error?: string;
  disabled?: boolean;
}) {
  return (
    <Field label="名称" {...(error ? { error } : {})}>
      <Input defaultValue={value} placeholder="输入名称" disabled={disabled} />
    </Field>
  );
}

function inputBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="input-default" width={720} pad itemWidth={320}>
        <NameField value="研究助手" />
        <NameField value="" />
      </RefBlock>
      <RefBlock
        id="input-focus"
        width={720}
        pad
        itemWidth={320}
        force={{ pseudo: ["focus-within"], selector: '[data-part="input"]' }}
      >
        <NameField value="研究助手" />
      </RefBlock>
      <RefBlock id="input-error" width={720} pad itemWidth={320}>
        <NameField value="" error="名称不能为空。" />
      </RefBlock>
      <RefBlock id="input-disabled" width={720} pad itemWidth={320}>
        <NameField value="研究助手" disabled />
      </RefBlock>
      <RefBlock id="input-action" width={720} pad itemWidth={400}>
        <Field
          label="添加域名"
          help="完整主机名（files.example.com）或通配符（*.example.com）。"
          action={<Button>添加</Button>}
        >
          <Input defaultValue="" placeholder="*.example.com" />
        </Field>
      </RefBlock>
    </>
  );
}

// ── Select ──────────────────────────────────────────────────────────────────

const LONG_OPTIONS = LONG_MODELS_FIXTURE.groups.flatMap((g) =>
  g.models.map((m) => ({ value: m.id, label: m.label })),
);

function SelectField({
  state,
}: {
  state: "default" | "placeholder" | "open" | "long" | "disabled" | "error" | "person";
}) {
  const S = SELECT_FIXTURE;
  const long = state === "long";
  const person = state === "person";
  return (
    <Field
      label={person ? SELECT_PERSON_FIXTURE.label : long ? S.longLabel : S.label}
      {...(state === "error" ? { error: S.error } : {})}
    >
      <Select
        options={
          long
            ? LONG_OPTIONS
            : person
              ? SELECT_PERSON_FIXTURE.options.map((o) => ({ ...o, person: { avatarUrl: null } }))
              : S.options
        }
        value={
          long
            ? LONG_MODELS_FIXTURE.selected
            : person
              ? SELECT_PERSON_FIXTURE.value
              : state === "placeholder"
                ? ""
                : S.value
        }
        placeholder={S.placeholder}
        onChange={noop}
        disabled={state === "disabled"}
        referenceOpen={state === "open" || long || person}
      />
    </Field>
  );
}

/** The form Select (spec §6.2): closed, placeholder, the open list, a long list, disabled, error. */
function selectBlocks(): ReactNode {
  return (
    <>
      {(["default", "placeholder", "disabled", "error"] as const).map((s) => (
        <RefBlock key={s} id={`select-${s}`} width={720} pad itemWidth={320}>
          <SelectField state={s} />
        </RefBlock>
      ))}
      {/* the list drawn open under the field: three options, the selected one checked */}
      <RefBlock id="select-open" width={720} height={220} pad itemWidth={320}>
        <SelectField state="open" />
      </RefBlock>
      {/* options with a person (spec §6.2): the 16 circle before each label, in the field and the list */}
      <RefBlock id="select-person" width={720} height={220} pad itemWidth={320}>
        <SelectField state="person" />
      </RefBlock>
      {/* 100 models: the filter, the list capped at layout.menu-max-height, scrolled to the
          selected one */}
      <RefBlock id="select-long" width={720} height={440} pad itemWidth={320}>
        <SelectField state="long" />
      </RefBlock>
      {/* option groups (spec §6.2): each title in the menu-label look over its options */}
      <RefBlock id="select-groups" width={720} height={300} pad itemWidth={320}>
        <Field label={SELECT_GROUPS_FIXTURE.label}>
          <Select
            options={SELECT_GROUPS_FIXTURE.options}
            value={SELECT_GROUPS_FIXTURE.value}
            onChange={noop}
            referenceOpen
          />
        </Field>
      </RefBlock>
    </>
  );
}

// ── Segmented, switch, filter chip ─────────────────────────────────────────

const RANGES = ["1H", "24H", "7D", "30D"].map((v) => ({ value: v, label: v }));

function segmentedBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="segmented-default" width={360} pad>
        <Segmented label="时间范围" options={RANGES} value="1H" onChange={noop} />
      </RefBlock>
      <RefBlock id="segmented-selected" width={360} pad>
        <Segmented label="时间范围" options={RANGES} value="24H" onChange={noop} />
      </RefBlock>
      <RefBlock
        id="segmented-focus"
        width={360}
        pad
        force={{ pseudo: ["focus", "focus-visible"], selector: '[aria-checked="true"]' }}
      >
        <Segmented label="时间范围" options={RANGES} value="24H" onChange={noop} />
      </RefBlock>
    </>
  );
}

function SandboxSwitch({ on }: { on: boolean }) {
  return <SwitchField label="在沙箱里运行" checked={on} onChange={noop} />;
}

function switchBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="switch-default" width={360} pad>
        <SandboxSwitch on={false} />
      </RefBlock>
      <RefBlock id="switch-selected" width={360} pad>
        <SandboxSwitch on />
      </RefBlock>
      <RefBlock
        id="switch-focus"
        width={360}
        pad
        force={{ pseudo: ["focus", "focus-visible"], selector: '[data-part="switch"]' }}
      >
        <SandboxSwitch on />
      </RefBlock>
    </>
  );
}

function Chips({ selected }: { selected?: number }) {
  return (
    <Stack direction="row" gap={12} align="center" wrap>
      {LIST_PAGE_FIXTURE.chips.map((c, i) => (
        <FilterChip
          key={c.label}
          label={c.label}
          count={c.count}
          selected={i === selected}
          onSelect={noop}
        />
      ))}
    </Stack>
  );
}

function filterChipBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="filter-chip-default" width={480} pad>
        <Chips />
      </RefBlock>
      <RefBlock id="filter-chip-selected" width={480} pad>
        <Chips selected={0} />
      </RefBlock>
      <RefBlock
        id="filter-chip-focus"
        width={480}
        pad
        force={{
          pseudo: ["focus", "focus-visible"],
          selector: '[data-part="filter-chip"]:nth-child(2)',
        }}
      >
        <Chips selected={0} />
      </RefBlock>
    </>
  );
}

// ── Table ───────────────────────────────────────────────────────────────────

const STATUS_ICON: Partial<Record<FixtureConnectorRow["status"], IconName>> = {
  "needs-auth": "circle-alert",
  error: "circle-x",
  disabled: "ban",
};
const STATUS_TONE = {
  connected: "muted",
  "needs-auth": "warn",
  error: "fail",
  disabled: "muted",
} as const;

function StatusCell({ status }: { status: FixtureConnectorRow["status"] }) {
  const icon = STATUS_ICON[status];
  return (
    <Text tone={STATUS_TONE[status]}>
      <Stack direction="row" gap={4} align="center">
        {icon ? <Icon name={icon} size={12} /> : null}
        {CONNECTOR_STATUS_LABEL[status]}
      </Stack>
    </Text>
  );
}

const C = LIST_PAGE_FIXTURE.columns;
// The reference's column widths for a table `width` wide: the name 34%, the row-menu column 48
// (`control.dense` + 2 × `space.3`), and the five other columns share the rest equally.
function columnsFor(width: number): Column<FixtureConnectorRow>[] {
  const NAME_W = Math.round(width * 0.34);
  const COL_W = Math.round((width - NAME_W - (SIZES.control.dense + 2 * SIZES.space[3])) / 5);
  return [
    {
      key: "name",
      header: C.name,
      width: NAME_W,
      cell: (r) => (
        <CellTitle title={r.name} description={r.description} initial={r.name.slice(0, 1)} />
      ),
    },
    { key: "type", header: C.type, width: COL_W, tone: "muted", cell: (r) => r.type },
    {
      key: "status",
      header: C.status,
      width: COL_W,
      cell: (r) => <StatusCell status={r.status} />,
    },
    { key: "tools", header: C.tools, width: COL_W, align: "right", cell: (r) => r.tools },
    {
      key: "calls",
      header: C.calls7d,
      width: COL_W,
      align: "right",
      tone: "muted",
      cell: (r) => r.calls7d,
    },
    { key: "owner", header: C.owner, width: COL_W, tone: "muted", cell: (r) => r.owner },
  ];
}
const COLUMNS = columnsFor(LIST);

function ConnectorTable({
  rows = LIST_PAGE_FIXTURE.rows.length,
  state = "ready",
  activeKey,
}: {
  rows?: number;
  state?: "ready" | "loading" | "empty";
  activeKey?: string;
}) {
  return (
    <DataTable<FixtureConnectorRow>
      label={LIST_PAGE_FIXTURE.title}
      columns={COLUMNS}
      rows={state === "ready" ? LIST_PAGE_FIXTURE.rows.slice(0, rows) : []}
      rowKey={(r) => r.id}
      rowHeight="roomy"
      state={state === "loading" ? "loading" : "ready"}
      empty={{
        title: LIST_PAGE_FIXTURE.empty.title,
        action: <Button>{LIST_PAGE_FIXTURE.empty.action}</Button>,
      }}
      rowMenu={() => [{ label: "编辑", onSelect: noop }]}
      {...(activeKey ? { activeKey } : {})}
    />
  );
}

/** The connector table read page by page (spec §6.6 "Pages"), five rows of page 2. */
function PagedConnectorTable({ variant }: { variant?: "capped" | "loading" }) {
  const P = PAGED_TABLE_FIXTURE;
  return (
    <DataTable<FixtureConnectorRow>
      label={LIST_PAGE_FIXTURE.title}
      columns={COLUMNS}
      rows={LIST_PAGE_FIXTURE.rows.slice(0, 5)}
      rowKey={(r) => r.id}
      rowHeight="roomy"
      rowMenu={() => [{ label: "编辑", onSelect: noop }]}
      paging={{
        page: variant === "capped" ? P.capped.page : P.page,
        size: P.size,
        total: variant === "capped" ? P.capped.total : P.total,
        ...(variant === "capped" ? { totalCapped: true, hasNext: true } : {}),
        ...(variant === "loading" ? { loading: true } : {}),
        onPage: noop,
        onSize: noop,
      }}
    />
  );
}

function tableBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="table-default" width={LIST}>
        <ConnectorTable />
      </RefBlock>
      <RefBlock
        id="table-row-hover"
        width={LIST}
        force={{ pseudo: ["hover"], selector: `tr[data-row-key="${TABLE_HOVER_ROW}"]` }}
      >
        <ConnectorTable rows={5} />
      </RefBlock>
      <RefBlock id="table-row-selected" width={LIST}>
        <ConnectorTable rows={5} activeKey={TABLE_SELECTED_ROW} />
      </RefBlock>
      <RefBlock id="table-loading" width={LIST}>
        <ConnectorTable state="loading" />
      </RefBlock>
      <RefBlock id="table-empty" width={LIST}>
        <ConnectorTable state="empty" />
      </RefBlock>
      {/* Phones: measured in a 390 window, where the rows stack (spec §6.6, §9.3). */}
      <RefBlock id="table-narrow" width={390}>
        <ConnectorTable rows={3} />
      </RefBlock>
      {/* Pages (spec §6.6 "Pages"): Pagination under the rows, the capped count, a page in flight */}
      <RefBlock id="table-paged" width={LIST}>
        <PagedConnectorTable />
      </RefBlock>
      <RefBlock id="table-paged-capped" width={LIST}>
        <PagedConnectorTable variant="capped" />
      </RefBlock>
      <RefBlock id="table-paged-loading" width={LIST}>
        <PagedConnectorTable variant="loading" />
      </RefBlock>
    </>
  );
}

// ── Icon ────────────────────────────────────────────────────────────────────

function iconBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="icon-set-16" width={LIST} pad>
        <IconGallery size={16} />
      </RefBlock>
      <RefBlock id="icon-set-14" width={LIST} pad>
        <IconGallery size={14} />
      </RefBlock>
      <RefBlock id="icon-set-12" width={LIST} pad>
        <IconGallery size={12} />
      </RefBlock>
    </>
  );
}

// ── Sidebar ─────────────────────────────────────────────────────────────────

const SIDEBAR_W = SIZES.layout.sidebar;
const SIDEBAR_H = 820;
/** Links stay on this page (`?at=<id>`), so the interaction spec can follow them. */
const here = (id: string) => `/dev/ui/reference/sidebar?at=${encodeURIComponent(id)}`;

function SidebarBlock({
  id,
  force,
  ...o
}: SidebarFixture & {
  id: string;
  force?: { pseudo: ("hover" | "focus" | "focus-visible")[]; selector: string };
}) {
  return (
    <RefBlock id={id} width={SIDEBAR_W} height={SIDEBAR_H} {...(force ? { force } : {})}>
      <Sidebar {...sidebarProps(o, here)} mode="full" />
    </RefBlock>
  );
}

const navAt = (id: string) => `[data-part="nav-item"][href*="at=${id}"]`;
const stepAt = (id: string) => `[data-part="step-item"][href*="at=${id}"]`;

/**
 * One link's navigation pending, the way next/link does it: the link provides its status and the
 * provider's `useLinkPending` reads it inside the link (LinkPendingMark).
 */
const PendingHere = createContext(false);
const usePendingHere = () => useContext(PendingHere);
function pendingLink(target: string): LinkComponent {
  return function PendingLink({ href, children, replace: _replace, ...rest }) {
    return (
      <PendingHere.Provider value={href === target}>
        <a href={href} {...rest}>
          {children}
        </a>
      </PendingHere.Provider>
    );
  };
}
const PENDING_LINK = pendingLink(here("channels"));

/** The setup sidebar with the 连接渠道 step's navigation pending (its accent underline). */
function PendingSidebar() {
  const locale = useDesignLocale();
  return (
    <DesignProvider locale={locale} link={PENDING_LINK} useLinkPending={usePendingHere}>
      <Sidebar {...sidebarProps({ context: "setup", active: "agent" }, here)} mode="full" />
    </DesignProvider>
  );
}

function SidebarAccountStatusBlock(props: SidebarFixture) {
  const scheme = usePageScheme();
  return <SidebarBlock id="sidebar-account-status" {...props} accountStatusTheme={scheme} />;
}

function sidebarBlocks(): ReactNode {
  const base = { active: "agents", activeConversation: "cnv_r2" };
  return (
    <>
      <SidebarBlock id="sidebar-default" {...base} />
      <SidebarBlock
        id="sidebar-item-hover"
        {...base}
        force={{ pseudo: ["hover"], selector: navAt("skills-connectors") }}
      />
      <SidebarBlock
        id="sidebar-item-focus"
        {...base}
        // The inbox left the nav items for the brand row (an icon button) and there is no home
        // item: the focus ring is shown on 连接器, a nav item every sidebar has (guests' too).
        force={{ pseudo: ["focus", "focus-visible"], selector: navAt("skills-connectors") }}
      />
      <SidebarBlock id="sidebar-conversation-active" activeConversation="cnv_r2" />
      <SidebarBlock id="sidebar-group-collapsed" {...base} collapsed={["loc_core"]} />
      <SidebarBlock id="sidebar-more-open" active="plugins" activeConversation="cnv_r2" moreOpen />
      <SidebarBlock id="sidebar-filter" {...base} filter={{ q: "", state: "waiting" }} />
      <SidebarBlock id="sidebar-filter-empty" {...base} filter={{ q: "发票", state: "all" }} />
      <SidebarBlock id="sidebar-archived" {...base} archived />
      <SidebarBlock id="sidebar-empty" {...base} state="empty" />
      <SidebarBlock id="sidebar-loading" {...base} state="loading" />
      <SidebarBlock id="sidebar-error" {...base} state="error" />
      <SidebarBlock
        id="sidebar-long-title"
        active="agents"
        activeConversation="cnv_l1"
        groups="long"
      />
      <SidebarBlock id="sidebar-many-groups" active="agents" groups="many" />
      <SidebarBlock id="sidebar-guest" {...base} level="guest" />
      <SidebarBlock id="sidebar-onboarding" {...base} onboarding />
      <SidebarAccountStatusBlock {...base} />
      <SidebarBlock id="sidebar-account-menu" {...base} accountMenu />
      <SidebarBlock id="sidebar-admin" context="admin" active="accounts" />
      {/* The rail of the medium class: no expand button, Conversations opens a sheet */}
      <RefBlock id="sidebar-rail-medium" width={200} height={SIDEBAR_H}>
        <Sidebar {...sidebarProps({ active: "agents" }, here)} mode="rail" railMedium />
      </RefBlock>
      <RefBlock
        id="sidebar-rail"
        width={200}
        height={SIDEBAR_H}
        force={{ pseudo: ["hover"], selector: navAt("agents") }}
      >
        <Sidebar {...sidebarProps({ active: "agents" }, here)} mode="rail" railTooltip="agents" />
      </RefBlock>
      {/* The setup context (web-SSR spec §4) */}
      <SidebarBlock id="sidebar-setup" context="setup" active="agent" />
      <SidebarBlock id="sidebar-setup-waiting" context="setup" setup="member" active="home" />
      <SidebarBlock
        id="sidebar-setup-hover"
        context="setup"
        active="agent"
        force={{ pseudo: ["hover"], selector: stepAt("channels") }}
      />
      <SidebarBlock
        id="sidebar-setup-focus"
        context="setup"
        active="agent"
        force={{ pseudo: ["focus", "focus-visible"], selector: stepAt("model") }}
      />
      <RefBlock id="sidebar-setup-rail" width={240} height={SIDEBAR_H}>
        <Sidebar
          {...sidebarProps({ context: "setup", setup: "member", active: "home" }, here)}
          mode="rail"
          railTooltip="model"
        />
      </RefBlock>
      <RefBlock id="sidebar-pending" width={SIDEBAR_W} height={SIDEBAR_H}>
        <PendingSidebar />
      </RefBlock>
    </>
  );
}

// ── Page header, stat cards, action row ──────────────────────────────────

const L = LIST_PAGE_FIXTURE;
const F = FORM_PAGE_FIXTURE;
const ACTIONS: HeaderAction[] = [
  { label: L.secondaryAction, variant: "default" },
  { label: L.primaryAction, variant: "primary", icon: "plus" },
];

function pageHeaderBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="page-header-title" width={LIST} pad>
        <PageHeader path={F.path.slice(0, 1)} title={PAGE_HEADER_FIXTURE.title} />
      </RefBlock>
      <RefBlock id="page-header-path" width={LIST} pad>
        <PageHeader path={F.path} title={PAGE_HEADER_FIXTURE.pathTitle} />
      </RefBlock>
      <RefBlock id="page-header-description-actions" width={LIST} pad>
        <PageHeader path={LP} title={L.title} description={L.description} actions={ACTIONS} />
      </RefBlock>
      <RefBlock id="page-header-long-title" width={640} pad>
        <PageHeader
          path={LP}
          title={PAGE_HEADER_FIXTURE.longTitle}
          description={L.description}
          actions={ACTIONS}
        />
      </RefBlock>
      {/* A title-less head (spec §4.2): the page draws its own name band as the first block, so the
          path and the actions share one row and the name is a visually hidden h1. */}
      <RefBlock id="page-header-no-title" width={LIST} pad>
        <PageHeader path={LP} title="Laptop" titleHidden actions={ACTIONS} />
      </RefBlock>
      {/* An object's page leads row 2 with its avatar at 40 (spec §4.2, §6.30). */}
      <RefBlock id="page-header-avatar" width={LIST} pad>
        <PageHeader
          path={LP}
          title="研究助手"
          description={L.description}
          avatar={<Avatar value={{ kind: "preset", id: "capybara" }} name="研究助手" size={40} />}
        />
      </RefBlock>
      {/* Loading (spec §4.2): the title is a title-size bar, two action blocks and two tab bars
          stand in for what the page does not know yet. */}
      <RefBlock id="page-header-loading" width={LIST} pad>
        <PageHeader
          path={F.path.slice(0, 1)}
          title=""
          loading={{ title: true, actions: 2, tabs: 2 }}
        />
      </RefBlock>
      {/* The same loading header on a phone: the placeholders are 40 px like the real parts. */}
      <RefBlock id="page-header-narrow-loading" width={390} pad>
        <PageHeader
          path={F.path.slice(0, 1)}
          title=""
          loading={{ title: true, actions: 2, tabs: 2 }}
        />
      </RefBlock>
      {/* Phones: measured in a 390 window: the search on its own line, the tabs scroll, 40 px
          tap targets (spec §4.2, §9.3). */}
      <RefBlock id="page-header-narrow" width={390} pad>
        <PageHeader
          path={F.path.slice(0, 1)}
          title={PAGE_HEADER_FIXTURE.title}
          actions={ACTIONS}
          tabs={PAGE_HEADER_FIXTURE.tabs}
          activeTab="all"
          search={{ label: PAGE_HEADER_FIXTURE.search, value: "", onChange: noop }}
        />
      </RefBlock>
    </>
  );
}

// ── Skeleton primitives (spec §6.29) ─────────────────────────────────────

function skeletonBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="skeleton-text" width={400} pad>
        <Stack gap={8}>
          <SkeletonText width="30%" size="title" />
          <SkeletonText width="55%" />
          <SkeletonText width="70%" size="small" />
          <SkeletonText width="100%" size="prose" />
        </Stack>
      </RefBlock>
      <RefBlock id="skeleton-box" width={400} pad>
        <Stack gap={8}>
          <SkeletonBox part="dense" width={96} />
          <SkeletonBox part="default" width={96} />
          <SkeletonBox part="prominent" width={96} />
          <SkeletonBox part="mark" />
        </Stack>
      </RefBlock>
      <RefBlock id="skeleton-group" width={400} pad>
        <SkeletonGroup label="Reference">
          <Stack gap={8}>
            <SkeletonText width="55%" />
            <SkeletonBox part="default" width={96} />
          </Stack>
        </SkeletonGroup>
      </RefBlock>
    </>
  );
}

// Linked stat cards: only the first card links, so the forced state lands on one card.
const LINKED_METRICS = L.metrics.map((m, i) => (i === 0 ? { ...m, href: "/dev/ui" } : m));

function statCardsBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="stat-cards-four" width={LIST} pad>
        <StatCards metrics={L.metrics} />
      </RefBlock>
      <RefBlock id="stat-cards-five" width={LIST} pad>
        <StatCards metrics={L.metricsFive} />
      </RefBlock>
      <RefBlock id="stat-cards-tones" width={640} pad>
        <StatCards metrics={L.metrics} />
      </RefBlock>
      <RefBlock
        id="stat-cards-link-hover"
        width={640}
        pad
        force={{ pseudo: ["hover"], selector: 'a[data-part="stat-card"]' }}
      >
        <StatCards metrics={LINKED_METRICS} />
      </RefBlock>
      <RefBlock
        id="stat-cards-link-focus"
        width={640}
        pad
        force={{ pseudo: ["focus", "focus-visible"], selector: 'a[data-part="stat-card"]' }}
      >
        <StatCards metrics={LINKED_METRICS} />
      </RefBlock>
      {/* Phones: measured in a 390 window, two columns (spec §6.14, §9.3). */}
      <RefBlock id="stat-cards-narrow" width={390} pad>
        <StatCards metrics={L.metrics} />
      </RefBlock>
    </>
  );
}

function FormActionRow({ clean }: { clean?: boolean }) {
  return clean ? (
    <ActionRow unsaved={0} primary={{ label: F.actionRow.save, disabled: true, onSelect: noop }} />
  ) : (
    <ActionRow
      unsaved={2}
      errors={1}
      cancel={{ label: F.actionRow.discard, onSelect: noop }}
      primary={{ label: F.actionRow.save, onSelect: noop }}
    />
  );
}

function actionRowBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="action-row-unsaved-errors" width={LIST}>
        <FormActionRow />
      </RefBlock>
      <RefBlock id="action-row-clean" width={LIST}>
        <FormActionRow clean />
      </RefBlock>
      {/* consent (§4.4): the acknowledgement in the info slot, the primary waiting on it */}
      <RefBlock id="action-row-consent" width={LIST}>
        <ActionRow
          consent={[{ label: F.actionRow.consent, checked: false, onChange: noop }]}
          cancel={{ label: F.actionRow.cancel, onSelect: noop }}
          primary={{ label: F.actionRow.approve, disabled: true, onSelect: noop }}
        />
      </RefBlock>
      {/* the compact form (§4.4): sticky, the primary on its own full-width line */}
      <RefBlock id="action-row-compact" width={390}>
        <FormActionRow />
      </RefBlock>
    </>
  );
}

// ── Templates: the full shell in a 1280 × 820 block ─────────────────────────

const TEMPLATE_W = 1280;
const TEMPLATE_H = 820;
// The list template's table spans the content column: the block minus the sidebar and gutters.
const TEMPLATE_COLUMNS = columnsFor(TEMPLATE_W - SIZES.layout.sidebar - 2 * SIZES.layout.gutter);
const stay = (route: string) => () => route;

function ShellFixture({
  active,
  route,
  children,
}: {
  active: string;
  route: string;
  children?: ReactNode;
}) {
  const { onOpenCommands: _, ...sidebar } = sidebarProps({ active }, stay(`/dev/ui/${route}`));
  return (
    <AppShell sidebar={sidebar} commands={COMMANDS}>
      {children}
    </AppShell>
  );
}

function ListTemplateBody() {
  return (
    <ListPage
      header={{
        path: LP,
        title: L.title,
        description: L.description,
        metrics: L.metrics,
        actions: ACTIONS,
      }}
    >
      <DataTable<FixtureConnectorRow>
        label={L.title}
        columns={TEMPLATE_COLUMNS}
        rows={L.rows}
        rowKey={(r) => r.id}
        rowHeight="roomy"
        rowMenu={() => [{ label: "编辑", onSelect: noop }]}
        toolbar={
          <>
            <Input
              aria-label={L.searchPlaceholder}
              placeholder={L.searchPlaceholder}
              prefix={<Icon name="search" size={14} />}
            />
            {L.chips.map((c, i) => (
              <FilterChip
                key={c.label}
                label={c.label}
                count={c.count}
                selected={i === 0}
                onSelect={noop}
              />
            ))}
          </>
        }
        toolbarEnd={
          <Text variant="small" tone="muted">
            {L.sort}
          </Text>
        }
        pagination={{ page: 1, pageSize: L.rows.length, total: 24, onPage: noop }}
      />
    </ListPage>
  );
}

function FormFieldView({ f }: { f: FixtureFormField }) {
  switch (f.kind) {
    case "input":
      return (
        <Field
          label={f.label}
          {...(f.error ? { error: f.error } : {})}
          {...(f.optional ? { optional: true } : {})}
        >
          <Input defaultValue={f.value} />
        </Field>
      );
    case "textarea":
      return (
        <Field
          label={f.label}
          {...(f.optional ? { optional: true } : {})}
          {...(f.counter ? { count: { value: f.value.length, max: 8000 } } : {})}
        >
          <Textarea
            defaultValue={f.value}
            rows={f.mono ? 4 : 2}
            {...(f.mono ? { code: true } : {})}
          />
        </Field>
      );
    case "select":
      return (
        <Field label={f.label}>
          <Select options={[{ value: f.value, label: f.value }]} defaultValue={f.value} />
        </Field>
      );
    case "segmented":
      return (
        <Field label={f.label}>
          <Segmented
            fill
            label={f.label}
            options={f.options.map((o) => ({ value: o, label: o }))}
            value={f.options[f.selected] ?? ""}
            onChange={noop}
          />
        </Field>
      );
    case "switches":
      return (
        <SwitchList
          label="工具"
          rows={f.rows.map((r) => ({
            id: r.name,
            name: r.name,
            description: r.description,
            meta: r.policy,
            checked: r.on,
            onChange: noop,
          }))}
        />
      );
  }
}

/**
 * The loading shapes of a section's fields, from the same fixture the loaded section draws (the
 * page's static layout: control kinds, help or error or counter lines, textarea rows, the paired
 * first two).
 */
function loadingShapes(fields: FixtureFormField[], paired: boolean): FieldShape[] {
  return fields.map((f, i) => {
    const shape: FieldShape = {};
    if (f.kind === "textarea") {
      shape.control = "textarea";
      shape.rows = f.mono ? 4 : 2;
    } else if (f.kind === "select" || f.kind === "segmented") {
      shape.control = f.kind;
    }
    if ((f.kind === "input" && f.error) || (f.kind === "textarea" && f.counter)) shape.help = true;
    if (paired && i === 0) shape.pair = true;
    return shape;
  });
}

function FormTemplateBody({ loading }: { loading?: boolean }) {
  return (
    <FormPage
      // Loading (spec §5.3): the page knows its parent path, not the object or its title; a head
      // loading its title over a two-segment parent path draws the path row as the loaded one does.
      header={loading ? { path: F.path.slice(0, 2), title: "" } : { path: F.path, title: F.title }}
      {...(loading ? { loading: true } : {})}
      actionRow={{
        unsaved: 2,
        errors: 1,
        cancel: { label: F.actionRow.discard, onSelect: noop },
        primary: { label: F.actionRow.save, onSelect: noop },
      }}
    >
      {F.sections.map((sec) => {
        const [a, b, ...rest] = sec.fields;
        const paired = a?.kind === "select" && b?.kind === "segmented";
        return (
          <FormSection
            key={sec.title}
            id={sec.title}
            title={sec.title}
            description={sec.description}
            flush={a?.kind === "switches"}
            {...(loading
              ? {
                  loading: {
                    fields:
                      a?.kind === "switches" ? a.rows.length : loadingShapes(sec.fields, paired),
                  },
                }
              : {})}
          >
            {paired ? (
              <Grid columns={2} gap={12}>
                <FormFieldView f={a} />
                <FormFieldView f={b} />
              </Grid>
            ) : null}
            {(paired ? rest : sec.fields).map((f) => (
              <FormFieldView key={f.id} f={f} />
            ))}
          </FormSection>
        );
      })}
    </FormPage>
  );
}

function templateListBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="template-list-page" width={TEMPLATE_W} height={TEMPLATE_H}>
        <ShellFixture active="connectors" route="/connectors">
          <ListTemplateBody />
        </ShellFixture>
      </RefBlock>
      {listLoadingBlocks()}
    </>
  );
}

function templateFormBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="template-form-loading" width={TEMPLATE_W} height={TEMPLATE_H}>
        <ShellFixture active="agents" route="/agents/研究助手/edit">
          <FormTemplateBody loading />
        </ShellFixture>
      </RefBlock>
      {templateFormPageBlock()}
    </>
  );
}

function templateFormPageBlock(): ReactNode {
  return (
    <RefBlock
      id="template-form-page"
      width={TEMPLATE_W}
      height={TEMPLATE_H}
      force={{
        pseudo: ["focus-within"],
        selector: '[data-part="textarea"]:not(:has([data-code]))',
      }}
    >
      <ShellFixture active="agents" route="/agents/研究助手/edit">
        <FormTemplateBody />
      </ShellFixture>
    </RefBlock>
  );
}

// ── Role pass ───────────────────────────────────────────────────────────────

function noAccessBlocks(): ReactNode {
  return (
    <RefBlock id="no-access-default" width={720} pad>
      <StatusPage
        header={{ path: [{ label: "capybara" }, { label: "channels" }], title: "渠道" }}
        kind="no-access"
        title="没有访问权限"
        description="「渠道」只对组织管理员开放。"
        need="组织管理员"
        ask="如需访问，请联系本组织的组织管理员。"
      />
    </RefBlock>
  );
}

const DELETE_ITEM = (
  <DangerZoneItem
    title="删除组织"
    description="所有成员都会失去这个组织的访问，智能体、会话与设置不再可用。"
    action={{ label: "删除组织…", onSelect: noop }}
  />
);

function dangerZoneBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="danger-zone-default" width={720} pad>
        <DangerZone title="危险操作">{DELETE_ITEM}</DangerZone>
      </RefBlock>
      <RefBlock id="danger-zone-two-items" width={720} pad>
        <DangerZone title="危险操作">
          <DangerZoneItem
            title="转让所有权"
            description="对方成为组织所有者，你将降为组织管理员。"
            action={{ label: "转让…", onSelect: noop }}
          />
          {DELETE_ITEM}
        </DangerZone>
      </RefBlock>
    </>
  );
}

function contentSectionBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="content-section-default" width={720} pad>
        <ContentSection title="技能" count={2} description="插件自带的技能，随插件启用。">
          <Text>· pdf-tools</Text>
          <Text>· meeting-notes</Text>
        </ContentSection>
      </RefBlock>
      <RefBlock id="content-section-empty" width={720} pad>
        <ContentSection title="扩展" empty="没有扩展。" />
      </RefBlock>
    </>
  );
}

function secretRevealBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="secret-reveal-default" width={480} pad>
        <SecretReveal label="令牌" value="cap_svc_4f9c2a7e1b8d" />
      </RefBlock>
      <RefBlock id="secret-reveal-copied" width={480} pad>
        <SecretReveal label="令牌" value="cap_svc_4f9c2a7e1b8d" copied />
      </RefBlock>
    </>
  );
}

const RAW_REFRESH_ERROR =
  "https://github.com/capybara-hq/plugins.git: cannot list the refs of https://github.com/capybara-hq/plugins.git: Access to github.com is refused: it resolves to a private or reserved address (add the hostname to net.allowPrivateHosts to allow an internal host).";

function errorDetailBlocks(): ReactNode {
  const summary = "市场地址解析到内网或保留地址，已被网络规则拦截。";
  return (
    <>
      <RefBlock id="error-detail-default" width={640} pad>
        <ErrorDetail summary={summary} detail={RAW_REFRESH_ERROR} />
      </RefBlock>
      <RefBlock id="error-detail-open" width={640} pad>
        <ErrorDetail summary={summary} detail={RAW_REFRESH_ERROR} defaultOpen />
      </RefBlock>
    </>
  );
}

function filePickerBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="file-picker-default" width={640} pad>
        <FilePicker dropLabel="松开即选择" onFiles={noop} />
      </RefBlock>
      <RefBlock id="file-picker-chosen" width={640} pad>
        <FilePicker dropLabel="松开即选择" onFiles={noop}>
          <Text>plugin-todo-0.3.1.tgz · 48 KB</Text>
        </FilePicker>
      </RefBlock>
    </>
  );
}

// ── Avatar (spec §6.30) ─────────────────────────────────────────────────────

/** The default sidebar with an agent avatar on each conversation row. */
function sidebarWithAvatars(): ReturnType<typeof sidebarProps> {
  const p = sidebarProps({}, here);
  const c = p.conversations;
  if (!c) return p;
  return {
    ...p,
    conversations: {
      ...c,
      groups: c.groups.map((g, i) => ({
        ...g,
        conversations: g.conversations.map((row, j) => ({
          ...row,
          agentAvatar: {
            kind: "preset" as const,
            id: AVATAR_PRESET_IDS[(i + j) % 10] ?? "capybara",
          },
        })),
      })),
    },
  };
}

/** Object rows whose meta names a person (spec §6.17, state `person`): the requester's 16 circle. */
function objectListBlocks(): ReactNode {
  const row = (mark: string, name: string, description: string, person: string, at: string) => (
    <ObjectRow
      mark={{ text: mark }}
      name={name}
      href="#"
      description={description}
      meta={[{ person: { name: person, avatarUrl: null } }, `申请于 ${at}`]}
      state={{ label: "待审批", tone: "muted" }}
      action={{ label: "查看", onSelect: noop }}
    />
  );
  return (
    <>
      <RefBlock id="object-list-person" width={1080} pad>
        <ObjectList label="待审批的插件">
          {row("T", "todo", "待办清单：智能体记下要做的事，逐项完成并汇报。", "Mia", "11-20 14:03")}
          {row("G", "github", "读取仓库、议题和拉取请求，按需评论。", "Lin", "11-19 09:12")}
        </ObjectList>
      </RefBlock>
      {/* Phones (spec §6.17 "Grouped list"): one rounded card of rows, no buttons on a row that
          opens something, a chevron at its end; measured in a 390 window. The first row is the
          two-line row (name, description) the 64 is measured on; the second adds the meta line
          that the state closes. */}
      <RefBlock id="object-list-compact" width={390} pad>
        <ObjectList label="技能">
          <ObjectRow
            mark={{ text: "T" }}
            name="todo"
            href="#todo"
            description="待办清单：智能体记下要做的事，逐项完成并汇报。"
            action={{ label: "查看", onSelect: noop }}
            menu={[{ label: "停用", onSelect: noop, danger: true }]}
          />
          <ObjectRow
            mark={{ text: "G" }}
            name="github"
            href="#github"
            description="读取仓库、议题和拉取请求，按需评论。"
            meta="平台 · 组织自选"
            state={{ label: "已启用", tone: "ok" }}
            action={{ label: "查看", onSelect: noop }}
          />
        </ObjectList>
      </RefBlock>
    </>
  );
}

function personNameBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="person-name-sizes" width={640} pad>
        <Stack direction="row" gap={12} align="center">
          <PersonName name="Grant" avatarUrl={null} size={24} />
          <PersonName name="Grant" avatarUrl={null} size={16} />
        </Stack>
      </RefBlock>
      <RefBlock id="person-name-image" width={640} pad>
        <Stack direction="row" gap={12} align="center">
          <PersonName name="Grant" avatarUrl={PERSON_AVATAR_FIXTURE} size={24} />
          <PersonName name="Grant" avatarUrl={PERSON_AVATAR_FIXTURE} size={16} />
        </Stack>
      </RefBlock>
      <RefBlock id="person-name-ellipsis" width={200} pad>
        <PersonName
          name="A member with a very long display name indeed"
          avatarUrl={null}
          size={24}
        />
      </RefBlock>
      <RefBlock id="person-name-secondary" width={640} pad>
        <Stack direction="row" gap={12} align="center">
          <PersonName name="Grant" avatarUrl={null} size={24} secondary="grant@example.com" />
          <PersonName name="Grant" avatarUrl={null} size={16} secondary="owner" />
        </Stack>
      </RefBlock>
    </>
  );
}

function avatarBlocks(): ReactNode {
  return (
    <>
      <RefBlock id="avatar-presets" width={640} pad>
        <Stack direction="row" gap={8} wrap>
          {AVATAR_PRESET_IDS.map((id) => (
            <Avatar key={id} value={{ kind: "preset", id }} name={id} size={40} />
          ))}
        </Stack>
      </RefBlock>
      <RefBlock id="avatar-sizes" width={640} pad>
        <Stack direction="row" gap={12} align="end">
          {AVATAR_SIZES.map((size) => (
            <Avatar key={size} value={{ kind: "preset", id: "capybara" }} name="水豚" size={size} />
          ))}
        </Stack>
      </RefBlock>
      <RefBlock id="avatar-initial" width={640} pad>
        <Stack direction="row" gap={12} align="end">
          {AVATAR_SIZES.map((size) => (
            <Avatar key={size} value={null} name="研究助手" size={size} />
          ))}
        </Stack>
      </RefBlock>
      {/* Where the avatar sits (spec §6.30): the title bar's path (16), a sidebar group row (16)
          and an object / agent list row (28). */}
      <RefBlock id="avatar-title-bar" width={760}>
        <TitleBar
          title="整理季度报表"
          untitled=""
          path={[
            { label: "acme" },
            { label: "研究助手", avatar: { kind: "preset", id: "capybara" } },
          ]}
          menu={[]}
          properties={{ pressed: false, onToggle: noop }}
          panels={[]}
        />
      </RefBlock>
      <RefBlock id="avatar-sidebar-row" width={SIDEBAR_W} height={SIDEBAR_H}>
        <Sidebar {...sidebarWithAvatars()} mode="full" />
      </RefBlock>
      <RefBlock id="avatar-list-row" width={640} pad>
        <ObjectList label="智能体">
          <ObjectRow
            mark={{ avatar: { kind: "preset", id: "fox" } }}
            name="研究助手"
            description="整理资料并给出摘要"
          />
          <ObjectRow mark={{ avatar: null }} name="周报助手" description="每周五生成周报" />
        </ObjectList>
      </RefBlock>
      {/* A person's circle (spec §6.30): the initial at 24, 40 and 64, then an image at 24. */}
      <RefBlock id="avatar-person" width={640} pad>
        <Stack direction="row" gap={12} align="end">
          {([24, 40, 64] as const).map((size) => (
            <Avatar key={size} shape="circle" value={null} name="Grant" size={size} />
          ))}
          <Avatar
            shape="circle"
            value={{ kind: "image", src: PERSON_AVATAR_FIXTURE }}
            name="Grant"
            size={24}
          />
        </Stack>
      </RefBlock>
      <RefBlock id="avatar-picker" width={640} pad>
        <AvatarPicker value={{ kind: "preset", id: "capybara" }} onChange={noop} onUpload={noop} />
      </RefBlock>
      {/* A theme's list (theme brand coverage spec §4): built-ins hidden, the theme's own after. */}
      <RefBlock id="avatar-picker-theme-presets" width={640} pad>
        <AvatarPicker
          value={{
            kind: "theme",
            key: THEME_AVATAR_FIXTURES[0].key,
            src: THEME_AVATAR_FIXTURES[0].src,
          }}
          onChange={noop}
          onUpload={noop}
          hidden={AVATAR_PRESET_IDS.filter((id) => id !== "capybara" && id !== "fox")}
          extra={THEME_AVATAR_FIXTURES}
        />
      </RefBlock>
      <RefBlock id="avatar-picker-upload-off" width={640} pad>
        <AvatarPicker
          value={{ kind: "preset", id: "fox" }}
          onChange={noop}
          uploadOffReason="未配置对象存储，无法上传图片；预设头像仍可使用。"
        />
      </RefBlock>
    </>
  );
}

export const REFERENCE_BLOCKS = {
  button: buttonBlocks,
  input: inputBlocks,
  select: selectBlocks,
  segmented: segmentedBlocks,
  switch: switchBlocks,
  "filter-chip": filterChipBlocks,
  table: tableBlocks,
  icon: iconBlocks,
  sidebar: sidebarBlocks,
  "page-header": pageHeaderBlocks,
  "head-rhythm": headRhythmBlocks,
  skeleton: skeletonBlocks,
  "stat-cards": statCardsBlocks,
  "action-row": actionRowBlocks,
  "template-list": templateListBlocks,
  "template-form": templateFormBlocks,
  ...TEMPLATE_LOADING_BLOCKS,
  ...BRAND_REFERENCE_BLOCKS,
  ...CONVERSATION_BLOCKS,
  ...CONVERSATION_PAGE_BLOCKS,
  ...COMPOSER_EDITOR_BLOCKS,
  "no-access": noAccessBlocks,
  "danger-zone": dangerZoneBlocks,
  "content-section": contentSectionBlocks,
  "secret-reveal": secretRevealBlocks,
  "error-detail": errorDetailBlocks,
  "file-picker": filePickerBlocks,
  avatar: avatarBlocks,
  ...AVATAR_STACK_BLOCKS,
  "person-name": personNameBlocks,
  "object-list": objectListBlocks,
  ...CONFIG_FORM_BLOCKS,
  ...BOX_BLOCKS,
  ...CARD_GRID_BLOCKS,
  ...OVERVIEW_SECTION_BLOCKS,
  ...TREND_CHART_BLOCKS,
  ...SCHEDULE_CALENDAR_BLOCKS,
  ...BOARD_BLOCKS,
  ...PRINCIPAL_PICKER_BLOCKS,
  ...THEME_SWATCH_BLOCKS,
  ...DEVICE_BLOCKS,
  ...TOUCH_BLOCKS,
  ...SHEET_BLOCKS,
  ...SHARE_BLOCKS,
  "list-detail": listDetailBlocks,
  "template-library": libraryBlocks,
} as const;
