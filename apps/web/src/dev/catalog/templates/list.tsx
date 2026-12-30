import {
  Button,
  Checkbox,
  type Column,
  DataTable,
  Icon,
  Input,
  KeyValue,
  ListPage,
  Select,
  Sheet,
  Sparkline,
  Stack,
  StatusMark,
  Text,
} from "@capybara-hq/design";
import { SELECT_GROUPS_FIXTURE } from "@capybara-hq/design/fixtures";
import { useState } from "react";
import { AGENT_MENU, AGENTS, type AgentRow, LIST_FACETS, LIST_KPIS, rateTone } from "../fixtures";
import { FixtureShell } from "../frame";

const COLUMNS: Column<AgentRow>[] = [
  {
    key: "name",
    header: "名称",
    width: 184,
    cell: (a) => (
      <Stack direction="row" gap={8} align="baseline" wrap>
        <Text truncate>{a.name}</Text>
        <Text variant="small" tone="faint">
          {a.ver}
        </Text>
      </Stack>
    ),
  },
  {
    key: "status",
    header: "状态",
    width: 100,
    cell: () => <StatusMark status="success" label="已发布" />,
  },
  {
    key: "model",
    secondary: true,
    header: "模型",
    width: 136,
    cell: (a) => (
      <Text tone="muted" pre>
        {a.model}
      </Text>
    ),
  },
  {
    key: "runs",
    secondary: true,
    header: "24H 运行",
    width: 116,
    cell: (a) => (
      <Stack direction="row" gap={4} align="center" justify="between" wrap>
        <Text>{a.runs}</Text>
        <Sparkline label={`${a.name} 24 小时运行趋势`} values={a.spark} />
      </Stack>
    ),
  },
  {
    key: "rate",
    header: "成功率",
    width: 64,
    align: "right",
    cell: (a) => <Text tone={rateTone(a.rate)}>{a.rate}</Text>,
  },
  { key: "owner", secondary: true, header: "所有者", width: 56, cell: (a) => a.owner },
  {
    key: "updated",
    header: "更新",
    width: 80,
    tone: "muted",
    sortable: true,
    cell: (a) => a.updated,
  },
];

// Keep the selection in ListBody so the inline rail and the filter sheet share it.
function useFacetRail() {
  const [on, setOn] = useState<Set<string>>(
    () =>
      new Set(
        LIST_FACETS.flatMap((g) => g.items.filter((i) => i.on).map((i) => `${g.name}:${i.label}`)),
      ),
  );
  const toggle = (k: string) =>
    setOn((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  return (
    <Stack gap={16}>
      {LIST_FACETS.map((g) => (
        <Stack key={g.name} gap={4}>
          <Text variant="small" tone="muted">
            {g.name}
          </Text>
          {g.items.map((i) => {
            const k = `${g.name}:${i.label}`;
            return (
              <Stack key={k} direction="row" justify="between" align="center">
                <Checkbox checked={on.has(k)} onChange={() => toggle(k)} label={i.label} />
                <Text variant="small" tone="faint">
                  {i.count}
                </Text>
              </Stack>
            );
          })}
        </Stack>
      ))}
    </Stack>
  );
}

const SOURCES = [
  { value: "all", label: "全部来源" },
  ...Array.from({ length: 11 }, (_, i) => ({ value: `src-${i + 1}`, label: `来源 ${i + 1}` })),
];

// Keep the original newest-first examples, then add older batches for the pager.
const LIST_AGENTS = Array.from({ length: Math.ceil(128 / AGENTS.length) }, (_, batch) =>
  batch === 0
    ? AGENTS
    : AGENTS.map((agent) => ({
        ...agent,
        name: `${agent.name}-${batch + 1}`,
        updated: `${batch + 3} 周前`,
      })),
)
  .flat()
  .slice(0, 128);

function ListBody({ onOpen }: { onOpen: (agent: AgentRow) => void }) {
  const rail = useFacetRail();
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const [source, setSource] = useState("all");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [time, setTime] = useState("7d");
  const [action, setAction] = useState("plugin");
  const active = (time !== "all" ? 1 : 0) + (action !== "" ? 1 : 0);
  const [sort, setSort] = useState<{ key: string; dir: "asc" | "desc" }>({
    key: "updated",
    dir: "desc",
  });
  const matches = LIST_AGENTS.filter((agent) => agent.name.toLowerCase().includes(query));
  if (sort.dir === "asc") matches.reverse();
  function resetPage() {
    setPage(1);
    setSelected(new Set());
  }
  return (
    <ListPage
      header={{
        path: [{ label: "capybara", href: "/dev/ui" }, { label: "agents" }],
        title: "智能体",
        count: String(LIST_AGENTS.length),
        metrics: LIST_KPIS,
        actions: [
          { label: "导入", variant: "default" },
          { label: "导出", variant: "default" },
          { label: "新建智能体", variant: "primary", icon: "plus", href: "/dev/ui/templates/form" },
        ],
      }}
      rail={rail}
      scope={{
        label: "来源",
        value: source,
        options: SOURCES,
        onChange: (value) => {
          setSource(value);
          resetPage();
        },
      }}
      // several field filters in one row after the scope (spec §5.1 "Filters"): unlabelled
      // selects whose values name themselves, a grouped one, and Clear filters
      filters={
        <>
          <Select
            aria-label="时间"
            value={time}
            onChange={(e) => {
              setTime(e.target.value);
              resetPage();
            }}
            options={[
              { value: "24h", label: "最近 24 小时" },
              { value: "7d", label: "最近 7 天" },
              { value: "all", label: "全部时间" },
            ]}
          />
          <Select
            aria-label="操作"
            value={action}
            onChange={(e) => {
              setAction(e.target.value);
              resetPage();
            }}
            options={SELECT_GROUPS_FIXTURE.options}
          />
          {active > 0 || search ? (
            <Button
              variant="ghost"
              onClick={() => {
                setSearch("");
                resetPage();
                setTime("all");
                setAction("");
              }}
            >
              清除筛选
            </Button>
          ) : null}
        </>
      }
      filterCount={active}
    >
      <DataTable<AgentRow>
        label="智能体"
        columns={COLUMNS}
        rows={matches.slice(0, page * pageSize)}
        rowKey={(a) => a.name}
        rowLabel={(a) => a.name}
        selection={{ selected, onChange: setSelected }}
        bulkActions={() => <Button density="dense">停用</Button>}
        onOpen={onOpen}
        rowMenu={(agent) =>
          AGENT_MENU.map((item) =>
            item !== "separator" && item.shortcut === "↵" && item.onSelect
              ? { ...item, onSelect: () => onOpen(agent) }
              : item,
          )
        }
        sort={{
          ...sort,
          onChange: (key, dir) => {
            setSort({ key, dir });
            resetPage();
          },
        }}
        toolbar={
          <Input
            type="search"
            aria-label="搜索智能体"
            placeholder="搜索"
            prefix={<Icon name="search" size={14} />}
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              resetPage();
            }}
          />
        }
        paging={{
          page,
          first: 1,
          size: pageSize,
          total: matches.length,
          onPage: (next, how) => {
            setPage(next);
            if (how !== "append") setSelected(new Set());
          },
          onSize: (size) => {
            setPageSize(size);
            resetPage();
          },
        }}
      />
    </ListPage>
  );
}

/** T2 agent list with the complete record available at every width. */
export function ListTemplate() {
  const [detail, setDetail] = useState<AgentRow | null>(null);
  return (
    <FixtureShell nav="agents">
      <ListBody onOpen={setDetail} />
      {detail ? (
        <Sheet
          open
          title={detail.name}
          meta={detail.ver}
          onOpenChange={(open) => {
            if (!open) setDetail(null);
          }}
        >
          <KeyValue
            rows={COLUMNS.filter((column) => column.key !== "name").map((column) => ({
              k: column.header,
              v: column.cell(detail),
            }))}
          />
        </Sheet>
      ) : null}
    </FixtureShell>
  );
}
