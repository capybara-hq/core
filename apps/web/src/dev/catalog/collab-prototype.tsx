"use client";

import {
  AppShell,
  Avatar,
  AvatarStack,
  type AvatarStackItem,
  type AvatarValue,
  Badge,
  Board,
  type BoardCard,
  Card,
  CardGrid,
  DetailPage,
  Disclosure,
  EmptyState,
  FilterChip,
  KeyValue,
  ListPage,
  Markdown,
  ObjectCard,
  PageLevelContext,
  PersonName,
  Select,
  Stack,
  StatusMark,
  Text,
  TextLink,
} from "@capybara-hq/design";
import { useState } from "react";
import { COMMANDS } from "./fixtures";
import { sidebarProps } from "./shell-fixture";

/**
 * `/dev/ui/pages/collab-<view>`: a prototype of three collab plugin screens (projects as cards,
 * the project board, an item's detail) drawn only from `@capybara-hq/design` with fake data, so the
 * redesign is judged in the real tokens and components. Not a shipped page: no kernel, no plugin.
 */
export type CollabPrototypeView = "projects" | "project" | "item";

const noop = () => {};
const preset = (id: "capybara" | "owl" | "fox" | "panda" | "penguin"): AvatarValue => ({
  kind: "preset",
  id,
});
const PROJECTS_HREF = "/dev/ui/pages/collab-projects";
const PROJECT_HREF = "/dev/ui/pages/collab-project";
const ITEM_HREF = "/dev/ui/pages/collab-item";
const ORG = { label: "acme", href: "/dev/ui" };

// ---------- 1. Projects as cards ----------

type Project = {
  key: string;
  name: string;
  description?: string;
  role: "所有者" | "负责人" | "成员";
  done: number;
  total: number;
  open: { 需求: number; 任务: number; 缺陷: number };
  confirm: number;
  people: number;
  agents: number;
};

const PROJECTS: Project[] = [
  {
    key: "ACC",
    name: "验收工作台",
    description:
      "持续验收的事项、产物与决策集中在这里：智能体执行任务，负责人在待验收列确认后关闭；每个事项都能回到产出它的会话。",
    role: "所有者",
    done: 18,
    total: 31,
    open: { 需求: 3, 任务: 6, 缺陷: 4 },
    confirm: 2,
    people: 3,
    agents: 2,
  },
  {
    key: "WEB",
    name: "官网改版",
    description: "capybarahq.com 的信息架构、文案与落地页重做，含中英双语与移动端适配。",
    role: "负责人",
    done: 7,
    total: 12,
    open: { 需求: 2, 任务: 3, 缺陷: 0 },
    confirm: 0,
    people: 2,
    agents: 1,
  },
  {
    key: "OPS",
    name: "运维巡检",
    description: "每日巡检生产与开发环境，异常自动建缺陷并指派给值班智能体。",
    role: "成员",
    done: 40,
    total: 52,
    open: { 需求: 0, 任务: 10, 缺陷: 2 },
    confirm: 1,
    people: 4,
    agents: 3,
  },
  {
    key: "MOB",
    name: "移动端",
    role: "所有者",
    done: 0,
    total: 0,
    open: { 需求: 0, 任务: 0, 缺陷: 0 },
    confirm: 0,
    people: 1,
    agents: 0,
  },
];

const ARCHIVED: Project[] = [
  {
    key: "Q3",
    name: "2026 Q3 迭代",
    description: "上季度的迭代计划，已全部完成并归档。",
    role: "成员",
    done: 46,
    total: 46,
    open: { 需求: 0, 任务: 0, 缺陷: 0 },
    confirm: 0,
    people: 5,
    agents: 2,
  },
];

const PEOPLE = ["Grant", "林岚", "周牧", "陈一", "许诺"];
const AGENTS: AvatarStackItem[] = [
  { kind: "agent", name: "构建助手", avatar: preset("capybara") },
  { kind: "agent", name: "评审员", avatar: preset("owl") },
  { kind: "agent", name: "测试员", avatar: preset("fox") },
];

/** The project's people, then its agents (with their preset avatars). */
function members(p: Project): AvatarStackItem[] {
  return [
    ...PEOPLE.slice(0, p.people).map((name) => ({ kind: "person" as const, name })),
    ...AGENTS.slice(0, p.agents),
  ];
}

/** The card's meta line: the open counts by type only (spec §6.34: progress and members say the rest). */
function projectMeta(p: Project): string[] | string {
  const counts = (["需求", "任务", "缺陷"] as const)
    .filter((t) => p.open[t] > 0)
    .map((t) => `${t} ${p.open[t]}`);
  return p.total === 0 ? "还没有事项" : counts.length > 0 ? counts : "全部完成";
}

function ProjectCard({ p, archived }: { p: Project; archived?: boolean }) {
  return (
    <ObjectCard
      avatar={{ text: p.key }}
      title={p.name}
      href={PROJECT_HREF}
      chips={[
        { label: p.role },
        ...(p.confirm > 0 ? [{ label: `待我确认 ${p.confirm}`, tone: "warn" as const }] : []),
      ]}
      {...(p.description !== undefined ? { description: p.description } : {})}
      {...(archived ? { state: { label: "已归档", tone: "muted" as const } } : {})}
      progress={{ done: p.done, total: p.total }}
      members={members(p)}
      meta={projectMeta(p)}
      menu={
        archived
          ? [
              { label: "恢复", onSelect: noop },
              { label: "删除", danger: true, onSelect: noop },
            ]
          : [
              { label: "项目设置", onSelect: noop },
              { label: "归档", onSelect: noop },
            ]
      }
      oneButton
    />
  );
}

function ProjectsView() {
  const [q, setQ] = useState("");
  const [tab, setTab] = useState("mine");
  return (
    <ListPage
      header={{
        path: [ORG, { label: "项目" }],
        title: "项目",
        count: PROJECTS.length,
        actions: [{ label: "新建项目", icon: "plus", variant: "primary", onSelect: noop }],
        tabs: [
          { id: "mine", label: "我参与的", count: PROJECTS.length, onSelect: () => setTab("mine") },
          { id: "all", label: "全部", count: 6, onSelect: () => setTab("all") },
        ],
        activeTab: tab,
        search: { label: "搜索项目", value: q, onChange: setQ },
      }}
    >
      <Stack gap={24}>
        <CardGrid label="项目">
          {PROJECTS.map((p) => (
            <ProjectCard key={p.key} p={p} />
          ))}
        </CardGrid>
        <Disclosure summary={<Text tone="muted">{`已归档 ${ARCHIVED.length}`}</Text>}>
          <CardGrid label="已归档的项目">
            {ARCHIVED.map((p) => (
              <ProjectCard key={p.key} p={p} archived />
            ))}
          </CardGrid>
        </Disclosure>
      </Stack>
    </ListPage>
  );
}

// ---------- 2. Project page (board) ----------

type ItemType = "需求" | "任务" | "缺陷";
type Item = BoardCard & {
  key: string;
  title: string;
  type: ItemType;
  priority: "P0" | "P1" | "P2" | null;
  responsible: { name: string } | null;
  agent: { name: string; avatar: AvatarValue; running: boolean } | null;
  confirm?: boolean;
};

const COLUMNS = [
  { id: "plan", title: "待规划" },
  { id: "doing", title: "进行中" },
  { id: "review", title: "待验收", locked: true, hint: "移到这里会请负责人确认" },
  { id: "done", title: "已完成" },
];

const GRANT = { name: "Grant" };
const LIN = { name: "林岚" };
const ZHOU = { name: "周牧" };
const BUILDER = { name: "构建助手", avatar: preset("capybara") };
const REVIEWER = { name: "评审员", avatar: preset("owl") };
const TESTER = { name: "测试员", avatar: preset("fox") };

const ITEMS: Item[] = [
  {
    id: "1",
    columnId: "doing",
    key: "ACC-1",
    title: "会话产出一键打包下载",
    type: "需求",
    priority: "P1",
    responsible: GRANT,
    agent: { ...BUILDER, running: true },
  },
  {
    id: "2",
    columnId: "plan",
    key: "ACC-7",
    title: "事项详情显示上级事项与子事项进度",
    type: "需求",
    priority: "P2",
    responsible: LIN,
    agent: null,
  },
  {
    id: "3",
    columnId: "plan",
    key: "ACC-9",
    title: "看板卡片在窄屏下标题被截断",
    type: "缺陷",
    priority: "P1",
    responsible: ZHOU,
    agent: { ...TESTER, running: false },
  },
  {
    id: "4",
    columnId: "plan",
    key: "ACC-11",
    title: "补齐项目设置页的 en 文案",
    type: "任务",
    priority: null,
    responsible: null,
    agent: null,
  },
  {
    id: "5",
    columnId: "doing",
    key: "ACC-4",
    title: "产物列表按会话分组",
    type: "任务",
    priority: "P2",
    responsible: LIN,
    agent: { ...REVIEWER, running: true },
  },
  {
    id: "6",
    columnId: "doing",
    key: "ACC-5",
    title: "上传超过 100 MB 的文件时进度条停在 99%",
    type: "缺陷",
    priority: "P0",
    responsible: GRANT,
    agent: { ...TESTER, running: false },
  },
  {
    id: "7",
    columnId: "review",
    key: "ACC-2",
    title: "决策记录支持引用会话中的消息",
    type: "需求",
    priority: "P1",
    responsible: GRANT,
    agent: { ...BUILDER, running: false },
    confirm: true,
  },
  {
    id: "8",
    columnId: "review",
    key: "ACC-3",
    title: "活动流合并同一智能体的连续更新",
    type: "任务",
    priority: null,
    responsible: ZHOU,
    agent: { ...REVIEWER, running: false },
    confirm: true,
  },
  {
    id: "9",
    columnId: "done",
    key: "ACC-6",
    title: "项目卡片显示待我确认数量",
    type: "任务",
    priority: "P2",
    responsible: LIN,
    agent: { ...BUILDER, running: false },
  },
];

/** A board card's content (no buttons or links: the card is the button, spec §6.69). */
function ItemCard({ item }: { item: Item }) {
  return (
    <Stack gap={8}>
      <Stack direction="row" gap={8} align="center" justify="between">
        <Text variant="small" tone="muted">
          {item.key}
        </Text>
        <Stack direction="row" gap={4} align="center">
          <Badge tone={item.type === "缺陷" ? "fail" : "default"}>{item.type}</Badge>
          {item.priority !== null && (
            <Badge tone={item.priority === "P0" ? "warn" : "default"}>{item.priority}</Badge>
          )}
        </Stack>
      </Stack>
      <Text>{item.title}</Text>
      {(item.responsible !== null || item.agent !== null || item.confirm) && (
        <Stack direction="row" gap={8} align="center" justify="between">
          <Stack direction="row" gap={8} align="center">
            <AvatarStack
              items={[
                ...(item.responsible !== null
                  ? [{ kind: "person" as const, name: item.responsible.name }]
                  : []),
                ...(item.agent !== null
                  ? [{ kind: "agent" as const, name: item.agent.name, avatar: item.agent.avatar }]
                  : []),
              ]}
            />
            {item.agent !== null && (
              <Text variant="small" tone="muted" truncate>
                {item.agent.name}
              </Text>
            )}
          </Stack>
          {item.confirm ? (
            <Text variant="small" tone="warn" icon="hand">
              待你确认
            </Text>
          ) : item.agent?.running ? (
            <StatusMark status="running" label="运行中" />
          ) : null}
        </Stack>
      )}
    </Stack>
  );
}

function ProjectView() {
  const [view, setView] = useState("board");
  const [type, setType] = useState("all");
  const [mine, setMine] = useState(false);
  const [q, setQ] = useState("");
  const [cards, setCards] = useState(ITEMS);
  const shown = cards.filter(
    (c) =>
      (type === "all" || c.type === type) &&
      (!mine || c.responsible === GRANT) &&
      (q === "" || c.title.includes(q) || c.key.includes(q)),
  );
  return (
    <ListPage
      header={{
        path: [ORG, { label: "项目", href: PROJECTS_HREF }, { label: "验收工作台" }],
        title: "验收工作台",
        count: "ACC",
        description: "持续验收的事项、产物与决策；智能体执行，负责人在待验收列确认后关闭。",
        actions: [
          { label: "项目设置", variant: "default", onSelect: noop },
          { label: "新建事项", icon: "plus", variant: "primary", onSelect: noop },
        ],
        tabs: [
          { id: "board", label: "看板", onSelect: () => setView("board") },
          { id: "list", label: "列表", onSelect: () => setView("list") },
        ],
        activeTab: view,
        search: { label: "搜索事项", value: q, onChange: setQ },
      }}
      scope={{
        label: "事项类型",
        value: type,
        options: [
          { value: "all", label: "全部", count: cards.length },
          { value: "需求", label: "需求", count: cards.filter((c) => c.type === "需求").length },
          { value: "任务", label: "任务", count: cards.filter((c) => c.type === "任务").length },
          { value: "缺陷", label: "缺陷", count: cards.filter((c) => c.type === "缺陷").length },
        ],
        onChange: setType,
      }}
      filters={<FilterChip label="我负责的" selected={mine} onSelect={() => setMine(!mine)} />}
      filterCount={mine ? 1 : 0}
    >
      <Board<Item>
        columns={COLUMNS.map((c) => ({
          ...c,
          count: shown.filter((s) => s.columnId === c.id).length,
        }))}
        cards={shown}
        renderCard={(item) => <ItemCard item={item} />}
        onMove={(id, to) =>
          setCards((all) => all.map((c) => (c.id === id ? { ...c, columnId: to } : c)))
        }
        onOpen={noop}
      />
    </ListPage>
  );
}

// ---------- 3. Item detail ----------

const OVERVIEW = `## 问题

一次会话常会产出多份文件（报告、截图、导出的表格），现在只能逐个下载；交给验收人时还要手动整理，容易漏。

## 目标

- 在会话的产物面板和事项的「产物」页签各放一个 **打包下载**，一次拿到这次会话的全部产物。
- 压缩包按会话标题命名，里面保留产物的原始文件名与目录。

## 验收标准

1. 产物 ≥ 2 个时出现「打包下载」，只有 1 个时不出现。
2. 500 MB 以内的产物在 30 秒内开始下载，超出时给出明确提示。
3. 已删除或无权访问的产物不进入压缩包，并在下载前说明缺了哪些。
`;

const STATUS_OPTIONS = COLUMNS.map((c) => ({ value: c.id, label: c.title }));

function ItemView() {
  const [tab, setTab] = useState("overview");
  const [status, setStatus] = useState("doing");
  return (
    <DetailPage
      header={{
        path: [
          ORG,
          { label: "项目", href: PROJECTS_HREF },
          { label: "验收工作台", href: PROJECT_HREF },
          { label: "ACC-1" },
        ],
        title: "ACC-1 会话产出一键打包下载",
        status: (
          <StatusMark
            status={status === "done" ? "success" : status === "review" ? "waiting" : "running"}
            label={COLUMNS.find((c) => c.id === status)?.title ?? ""}
          />
        ),
        actions: [
          { label: "编辑", variant: "default", onSelect: noop },
          {
            label: "更多操作",
            menu: [
              { label: "复制链接", onSelect: noop },
              { label: "移到其他项目", onSelect: noop },
              { label: "删除", danger: true, onSelect: noop },
            ],
          },
        ],
      }}
      tabs={{
        label: "事项页内导航",
        value: tab,
        onChange: setTab,
        items: [
          { id: "overview", label: "概览" },
          { id: "activity", label: "活动", count: 12 },
          { id: "artifacts", label: "产物", count: 2 },
          { id: "decisions", label: "决策", count: 1 },
          { id: "conversations", label: "会话", count: 2 },
        ],
      }}
      facts={
        <KeyValue
          columns={2}
          rows={[
            {
              k: "状态",
              v: (
                <Stack direction="row">
                  <Select
                    aria-label="状态"
                    density="dense"
                    options={STATUS_OPTIONS}
                    value={status}
                    onChange={(e) => setStatus(e.target.value)}
                  />
                </Stack>
              ),
            },
            { k: "负责人", v: <PersonName name="Grant" avatarUrl={null} size={16} /> },
            {
              k: "执行智能体",
              v: (
                <Stack direction="row" gap={8} align="center">
                  <Avatar value={BUILDER.avatar} name={BUILDER.name} size={16} />
                  <Text>{BUILDER.name}</Text>
                  <StatusMark status="running" label="运行中" />
                </Stack>
              ),
            },
            { k: "类型", v: "需求" },
            { k: "优先级", v: "P1" },
            { k: "上级事项", v: <TextLink href={ITEM_HREF}>ACC-0 产物体验</TextLink> },
            { k: "截止", v: "2026-12-05" },
            {
              k: "标签",
              v: (
                <Stack direction="row" gap={4}>
                  <Badge>产物</Badge>
                  <Badge>下载</Badge>
                </Stack>
              ),
            },
            {
              k: "工作会话",
              v: <TextLink href="/dev/ui/templates/conversation">打包下载的实现方案</TextLink>,
            },
            { k: "子事项", v: "2/2 已完成" },
          ]}
        />
      }
    >
      {tab === "overview" ? (
        <Card>
          <Markdown text={OVERVIEW} />
        </Card>
      ) : (
        <EmptyState size="page" text="原型只画了概览" />
      )}
    </DetailPage>
  );
}

// ---------- shell ----------

export function CollabPrototypeCatalog({ view }: { view: CollabPrototypeView }) {
  const { onOpenCommands: _, ...sidebar } = sidebarProps({ active: "" }, () => "#");
  return (
    <AppShell sidebar={sidebar} commands={COMMANDS}>
      <PageLevelContext.Provider value={view === "projects" ? "first" : "deeper"}>
        {view === "projects" ? (
          <ProjectsView />
        ) : view === "project" ? (
          <ProjectView />
        ) : (
          <ItemView />
        )}
      </PageLevelContext.Provider>
    </AppShell>
  );
}
