import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button, CellTitle, type Column, DataTable, DesignProvider } from "../src/index";

afterEach(cleanup);

type Row = { id: string; name: string; n: number };
const rows: Row[] = [
  { id: "a", name: "Alpha", n: 1 },
  { id: "b", name: "Beta", n: 2 },
  { id: "c", name: "Gamma", n: 3 },
];
const columns: Column<Row>[] = [
  { key: "name", header: "名称", cell: (r) => r.name, sortable: true },
  { key: "n", header: "数量", cell: (r) => r.n, align: "right" },
];

it("reveals a focused control behind the sticky name without moving an unobscured one", () => {
  const { container } = render(
    <Harness
      columns={[
        ...columns,
        {
          key: "role",
          header: "Role",
          fit: true,
          interactive: true,
          cell: (row) => <button type="button">{row.name}</button>,
        },
      ]}
    />,
  );
  const scroll = container.querySelector(".cb-table-scroll") as HTMLDivElement;
  const name = container.querySelector('td[data-lead="true"]') as HTMLElement;
  const control = screen.getByRole("button", { name: "Alpha" });
  vi.spyOn(name, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 154, 32));
  const bounds = vi.spyOn(control, "getBoundingClientRect");
  bounds.mockReturnValue(new DOMRect(145, 0, 120, 28));
  Object.defineProperties(scroll, { clientWidth: { value: 480 }, scrollWidth: { value: 545 } });
  scroll.scrollLeft = 65;
  act(() => control.focus());
  expect(scroll.scrollLeft).toBeLessThan(56);
  const left = scroll.scrollLeft;
  bounds.mockReturnValue(new DOMRect(180, 0, 120, 28));
  act(() => control.blur());
  act(() => control.focus());
  expect(scroll.scrollLeft).toBe(left);
  scroll.scrollLeft = 0;
  bounds.mockReturnValue(new DOMRect(471, 0, 44, 44));
  act(() => control.blur());
  act(() => control.focus());
  expect(scroll.scrollLeft).toBe(39);
});

it("marks secondary headers and their cells together for narrow table containers", () => {
  render(<Harness columns={columns.map((c) => (c.key === "n" ? { ...c, secondary: true } : c))} />);
  expect(document.querySelectorAll("th[data-secondary]")).toHaveLength(1);
  expect(document.querySelectorAll("td[data-secondary]")).toHaveLength(rows.length);
});

type Props = Partial<React.ComponentProps<typeof DataTable<Row>>>;

function Harness(props: Props & { initial?: string[] }) {
  const [sel, setSel] = useState<Set<string>>(new Set(props.initial ?? []));
  return (
    <DesignProvider locale="zh">
      <DataTable<Row>
        columns={columns}
        rows={rows}
        rowKey={(r) => r.id}
        label="测试表"
        selection={{ selected: sel, onChange: setSel }}
        bulkActions={() => <button type="button">批量删除</button>}
        {...props}
      />
    </DesignProvider>
  );
}

const plain = (props: Props) =>
  render(
    <DesignProvider locale="zh">
      <DataTable<Row>
        columns={columns}
        rows={rows}
        rowKey={(r) => r.id}
        label="测试表"
        {...props}
      />
    </DesignProvider>,
  );

describe("DataTable sideways scroller", () => {
  it("re-lays out its ancestors when its scrollbar comes or goes (WebKit), also after loading", () => {
    // WebKit keeps a flex ancestor's height from before the classic scrollbar appeared, so it hung
    // below the table over the next row; the scroller mounts only once rows are in
    const reports: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          reports.push(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
    try {
      const { container, rerender } = plain({ state: "loading" });
      expect(container.querySelector(".cb-table-scroll")).toBeNull();
      rerender(
        <DesignProvider locale="zh">
          <DataTable<Row> columns={columns} rows={rows} rowKey={(r) => r.id} label="测试表" />
        </DesignProvider>,
      );
      const scroll = container.querySelector(".cb-table-scroll") as HTMLDivElement;
      expect(scroll).not.toBeNull();
      let bar = 0;
      Object.defineProperty(scroll, "offsetHeight", { get: () => 120 + bar });
      Object.defineProperty(scroll, "clientHeight", { get: () => 120 });
      const set = vi.spyOn(scroll.style, "setProperty");
      const report = () =>
        act(() => {
          for (const r of reports) r();
        });
      report();
      expect(set).not.toHaveBeenCalled();
      bar = 15;
      report();
      expect(set).toHaveBeenCalledWith("min-height", "1px");
      expect(scroll.getAttribute("style") ?? "").toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("DataTable density and parts", () => {
  it("toolbar controls are default (28) and row menus dense; rowHeight is a data attribute", () => {
    plain({
      toolbar: <Button>导出</Button>,
      rowMenu: () => [{ label: "删除", onSelect: () => {} }],
      rowHeight: "roomy",
    });
    // The signed reference draws the toolbar at the default step (spec §6.6).
    expect(screen.getByRole("button", { name: "导出" }).getAttribute("data-density")).toBe(
      "default",
    );
    const menus = screen.getAllByRole("button", { name: "行操作" });
    expect(menus[0]?.getAttribute("data-density")).toBe("dense");
    const table = screen.getByRole("table", { name: "测试表" });
    expect(table.closest('[data-part="table"]')).toBeTruthy();
    expect(table.closest(".cb-table")?.getAttribute("data-row-height")).toBe("roomy");
    expect(table.querySelectorAll('[data-part="header-cell"]')).toHaveLength(3);
    expect(table.querySelectorAll('tbody [data-part="row"]')).toHaveLength(3);
    expect(table.querySelector('[data-part="row"] [data-part="cell"]')?.textContent).toBe("Alpha");
    expect(table.querySelectorAll('tbody [data-part="menu-cell"]')).toHaveLength(3);
  });
  it("keeps the toolbar, rows and footer together and restores focus when cancelling bulk actions", async () => {
    const user = userEvent.setup();
    render(
      <Harness
        toolbar={<Button>Filter</Button>}
        pagination={{ page: 1, pageSize: 2, total: 3, onPage: vi.fn() }}
      />,
    );
    const box = document.querySelector('[data-part="table-box"]') as HTMLElement;
    const toolbar = within(box).getByRole("button", { name: "Filter" });
    const row = within(box).getByRole("row", { name: /Alpha/ });
    expect(within(box).getByRole("navigation")).toBeTruthy();
    await user.click(within(row).getByRole("checkbox"));
    expect(within(box).queryByRole("button", { name: "Filter" })).toBeNull();
    await user.click(within(box).getByRole("button", { name: /取消选择/ }));
    expect(document.activeElement).toBe(row);
    expect(within(box).getByRole("button", { name: "Filter" })).toBe(toolbar);
    expect(within(row).getByRole("checkbox").getAttribute("aria-checked")).toBe("false");
  });

  it("toolbarEnd sits after the toolbar, in its own right-aligned part (sort, view switch)", () => {
    plain({ toolbar: <Button>筛选</Button>, toolbarEnd: <span>按最近调用排序</span> });
    const end = document.querySelector('[data-part="table-toolbar-end"]') as HTMLElement;
    expect(end.textContent).toBe("按最近调用排序");
    const toolbar = document.querySelector('[data-part="table-toolbar"]') as HTMLElement;
    expect(end.parentElement).toBe(toolbar);
    expect(toolbar.lastElementChild).toBe(end);
  });
  it("the bulk bar's actions are default, like the toolbar it replaces", () => {
    render(<Harness initial={["a"]} bulkActions={() => <Button>批量删除</Button>} />);
    expect(screen.getByRole("button", { name: "批量删除" }).getAttribute("data-density")).toBe(
      "default",
    );
  });
  it("rowHeight defaults to default", () => {
    const { container } = plain({});
    expect(container.querySelector(".cb-table")?.getAttribute("data-row-height")).toBe("default");
  });
  it("the empty state's action is default and the loading state draws skeleton bars", () => {
    const r = plain({ rows: [], empty: { title: "还没有连接器", action: <Button>添加</Button> } });
    expect(screen.getByRole("button", { name: "添加" }).getAttribute("data-density")).toBe(
      "default",
    );
    expect(r.container.querySelector('[data-part="table-empty"]')).toBeTruthy();
    // the one empty state, compact, inside the table's empty area (spec §6.18)
    const es = r.container.querySelector('[data-part="table-empty"] [data-part="empty-state"]');
    expect(es?.getAttribute("data-size")).toBe("compact");
    expect(screen.getByText("还没有连接器").getAttribute("data-part")).toBe("empty-state-text");
    cleanup();
    const l = plain({ state: "loading" });
    expect(l.container.querySelectorAll('[data-part="skeleton-bar"]').length).toBeGreaterThan(0);
  });
  it("loading announces itself to assistive tech", () => {
    plain({ state: "loading" });
    expect(screen.getByRole("status").textContent).toContain("正在加载");
  });
  it("every empty state sits under the header (spec §6.6)", () => {
    const kinds: Props[] = [
      { state: "loading" },
      { rows: [] },
      { rows: [], noResults: { description: "状态：失败", onClear: () => {} } },
      { state: "error", error: { code: "E1", onRetry: () => {} } },
    ];
    for (const k of kinds) {
      const r = plain(k);
      expect(r.container.querySelectorAll('thead [data-part="header-cell"]')).toHaveLength(2);
      cleanup();
    }
  });
  it("no results is the compact empty state: the sentence, no icon or art", () => {
    const r = plain({ rows: [], noResults: { description: "状态：失败", onClear: () => {} } });
    const area = r.container.querySelector('[data-empty="no-results"]') as HTMLElement;
    expect(area.querySelector('[data-part="empty-state"]')?.getAttribute("data-size")).toBe(
      "compact",
    );
    expect(area.querySelector('[data-icon="search-x"]')).toBeNull();
    expect(area.querySelector('[data-part="empty-illustration"]')).toBeNull();
  });
  it("a CellTitle first cell names the row checkbox", () => {
    render(
      <Harness
        columns={[
          {
            key: "name",
            header: "名称",
            cell: (r) => <CellTitle title={r.name} description="d" />,
          },
        ]}
      />,
    );
    expect(screen.getByRole("checkbox", { name: "选择 Alpha" })).toBeTruthy();
  });
});

describe("DataTable selection", () => {
  it("selection replaces the toolbar and Escape clears the selection", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <DesignProvider locale="zh">
        <DataTable<Row>
          columns={columns}
          rows={rows}
          rowKey={(r) => r.id}
          label="测试表"
          toolbar={<span>工具栏</span>}
          selection={{ selected: new Set(["a"]), onChange }}
          bulkActions={() => <button type="button">批量删除</button>}
        />
      </DesignProvider>,
    );
    expect(screen.getByText("已选 1 项")).toBeTruthy();
    expect(screen.getByText("批量删除")).toBeTruthy();
    expect(screen.getByText("工具栏").closest("[inert]")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(onChange).toHaveBeenCalledWith(new Set());
  });

  it("表头全选框半选为 mixed，禁用行不被全选", async () => {
    const user = userEvent.setup();
    render(<Harness initial={["a"]} isDisabled={(r) => r.id === "c"} />);
    const all = screen.getByRole("checkbox", { name: "全选" });
    expect(all.getAttribute("aria-checked")).toBe("mixed");
    await user.click(all);
    expect(screen.getByText("已选 2 项")).toBeTruthy();
    const rowC = screen.getByText("Gamma").closest("tr") as HTMLElement;
    expect((within(rowC).getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
    expect(rowC.getAttribute("data-state")).toContain("disabled");
  });

  it("键盘：↓ 移动焦点，空格勾选，↵ 打开", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<Harness onOpen={onOpen} />);
    const r1 = screen.getByText("Alpha").closest("tr") as HTMLElement;
    const r2 = screen.getByText("Beta").closest("tr") as HTMLElement;
    r1.focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(r2);
    await user.keyboard(" ");
    expect(screen.getByText("已选 1 项")).toBeTruthy();
    await user.keyboard("{Enter}");
    expect(onOpen).toHaveBeenCalledWith(rows[1]);
  });
});

describe("DataTable wrapping columns", () => {
  it("reserves space for an identity column without fitting its longest value", () => {
    plain({
      columns: [
        { key: "name", header: "Name", cell: (r) => r.name, minWidth: 128 },
        { key: "n", header: "Count", cell: (r) => r.n },
      ],
    });
    expect(screen.getByRole("columnheader", { name: "Name" }).style.minWidth).toBe("128px");
    expect(screen.getByRole("columnheader", { name: "Count" }).style.minWidth).toBe("");
    expect(screen.getByText("Alpha").closest("td")?.hasAttribute("data-fit")).toBe(false);
  });

  it("a wrap column's cells wrap onto more lines instead of an ellipsis; others stay one line", () => {
    const { container } = plain({
      columns: [
        ...columns,
        { key: "caps", header: "能力", cell: () => "工具 · 图片 · 文档 · 推理 · 缓存", wrap: true },
      ],
    });
    const cell = screen.getAllByText("工具 · 图片 · 文档 · 推理 · 缓存")[0]?.closest("td");
    expect(cell?.getAttribute("data-wrap")).toBe("true");
    const name = screen.getByText("Alpha").closest("td");
    expect(name?.getAttribute("data-wrap")).toBeNull();
    // The CSS turns off nowrap and the ellipsis for data-wrap cells, at every width
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/table.css"), "utf8");
    expect(css).toMatch(/td\[data-wrap="true"\][^{]*\{[^}]*white-space: normal/);
    expect(container.querySelector('td[data-wrap="true"] .cb-table-cell')).not.toBeNull();
  });
});

describe("DataTable fitting columns", () => {
  it("a fit column is as wide as its content and never truncated; a wrap column takes the rest", () => {
    const { container } = plain({
      columns: [
        { key: "id", header: "副本", cell: () => "MacBook-Pro.local", fit: true },
        { key: "why", header: "原因", cell: () => "部署配置缺失或不合法", wrap: true },
      ],
    });
    const th = screen.getByRole("columnheader", { name: "副本" });
    expect(th.getAttribute("data-fit")).toBe("true");
    const td = container.querySelector('td[data-fit="true"]');
    expect(td?.textContent).toBe("MacBook-Pro.local");
    expect(container.querySelector('td[data-wrap="true"]')?.getAttribute("data-fit")).toBeNull();
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/table.css"), "utf8");
    expect(css).toMatch(
      /th\[data-fit="true"\],\s*\.cb-table-el td\[data-fit="true"\] \{\s*width: 1%;\s*max-width: none;\s*white-space: nowrap;/,
    );
  });
});

describe("DataTable wrapping lists", () => {
  it("a wrap column's string list is one no-break unit per item, so lines break only at 「 · 」", () => {
    const { container } = plain({
      columns: [
        ...columns,
        { key: "caps", header: "能力", cell: () => ["工具", "推理", "缓存"], wrap: true },
      ],
    });
    const cell = container.querySelector('td[data-wrap="true"]') as HTMLElement;
    expect(cell.textContent).toBe("工具 · 推理 · 缓存");
    const items = [...cell.querySelectorAll('[data-part="cell-list-item"]')];
    // each item keeps its separator, so a line never starts with 「·」 and 「缓存」 never splits
    expect(items.map((i) => i.textContent)).toEqual(["工具 ·", "推理 ·", "缓存"]);
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/table.css"), "utf8");
    expect(css).toMatch(/\.cb-table-cell-list-item \{[^}]*white-space: nowrap/);
    expect(cell.querySelector(".cb-table-cell")?.getAttribute("title")).toBe("工具 · 推理 · 缓存");
  });
});

describe("DataTable rows", () => {
  it("activeKey 行 data-state 含 active；点击行调用 onOpen，点击复选框不调用", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<Harness activeKey="b" onOpen={onOpen} />);
    const r2 = screen.getByText("Beta").closest("tr") as HTMLElement;
    expect(r2.getAttribute("data-state")).toContain("active");
    await user.click(screen.getByText("Alpha"));
    expect(onOpen).toHaveBeenCalledTimes(1);
    const r1 = screen.getByText("Alpha").closest("tr") as HTMLElement;
    await user.click(within(r1).getByRole("checkbox"));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("an interactive column's control works without opening the row", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const onSwitch = vi.fn();
    plain({
      onOpen,
      columns: [
        ...columns,
        {
          key: "on",
          header: "开关",
          interactive: true,
          cell: (r) => (
            <button type="button" onClick={() => onSwitch(r.id)}>
              {`switch ${r.id}`}
            </button>
          ),
        },
      ],
    });
    await user.click(screen.getByRole("button", { name: "switch a" }));
    expect(onSwitch).toHaveBeenCalledWith("a");
    expect(onOpen).not.toHaveBeenCalled();
    await user.click(screen.getByText("Alpha"));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("CellTitle mono: the description is mono (an id or a version)", () => {
    plain({
      columns: [
        {
          key: "name",
          header: "名称",
          cell: (r) => <CellTitle title={r.name} description={`${r.id} · v1.0.0`} mono />,
        },
      ],
    });
    expect(screen.getByText("a · v1.0.0").getAttribute("data-mono")).toBe("true");
    expect(screen.getByRole("row", { name: /Alpha/ })).toBeTruthy();
  });

  it("CellTitle trailing: a version after the name never takes the ellipsis; the name does", () => {
    plain({
      columns: [
        {
          key: "name",
          header: "名称",
          cell: (r) => <CellTitle title={r.name} trailing="v0.1.0" description="上传已确认" />,
        },
      ],
    });
    const name = screen.getByText("Alpha");
    expect(name.getAttribute("title")).toBe("Alpha");
    const version = within(name.closest("tr") as HTMLElement).getByText("v0.1.0");
    expect(version.getAttribute("data-part")).toBe("cell-title-trailing");
    // one line: the name, then the version beside it
    expect(version.parentElement).toBe(name.parentElement);
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/table.css"), "utf8");
    const rule = css.slice(css.indexOf(".cb-cell-title-trailing {"));
    expect(rule.slice(0, rule.indexOf("}"))).toContain("flex: none");
  });

  it("勾选行 data-state 含 checked", () => {
    render(<Harness initial={["a"]} />);
    const r1 = screen.getByText("Alpha").closest("tr") as HTMLElement;
    expect(r1.getAttribute("data-state")).toContain("checked");
  });

  it("right 对齐与超长内容 title", () => {
    plain({ rows: [{ id: "x", name: "很长很长的名称", n: 9 }] });
    expect(screen.getByText("9").closest("td")?.getAttribute("data-align")).toBe("right");
    expect(screen.getByText("很长很长的名称").getAttribute("title")).toBe("很长很长的名称");
  });

  it("行菜单点击不触发 onOpen", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    const onSelect = vi.fn();
    plain({ onOpen, rowMenu: () => [{ label: "编辑", onSelect }] });
    const r1 = screen.getByText("Alpha").closest("tr") as HTMLElement;
    await user.click(within(r1).getByRole("button", { name: "行操作" }));
    await user.click(await screen.findByRole("menuitem", { name: "编辑" }));
    expect(onSelect).toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("某行的菜单项为空：该行不显示 ⋯（列仍保留，其他行照常）", () => {
    plain({ rowMenu: (r) => (r.id === rows[0]?.id ? [] : [{ label: "编辑", onSelect() {} }]) });
    const [r1, r2] = screen.getAllByRole("row").slice(1) as HTMLElement[];
    expect(within(r1 as HTMLElement).queryByRole("button", { name: "行操作" })).toBeNull();
    expect(within(r1 as HTMLElement).getAllByRole("cell")).toHaveLength(columns.length + 1);
    expect(within(r2 as HTMLElement).getByRole("button", { name: "行操作" })).toBeTruthy();
  });

  it("a row whose items are all disabled or separators has no action: no ⋯ either", () => {
    plain({
      rowMenu: (r) =>
        r.id === rows[0]?.id
          ? [{ label: "唯一的管理员", disabled: true, onSelect() {} }, "separator"]
          : [{ label: "编辑", onSelect() {} }],
    });
    const [r1, r2] = screen.getAllByRole("row").slice(1) as HTMLElement[];
    expect(within(r1 as HTMLElement).queryByRole("button", { name: "行操作" })).toBeNull();
    expect(within(r1 as HTMLElement).getAllByRole("cell")).toHaveLength(columns.length + 1);
    expect(within(r2 as HTMLElement).getByRole("button", { name: "行操作" })).toBeTruthy();
  });

  it("展开行：内容放进缩进容器，引导符由每行 CSS 前缀提供（不再单独渲染一行 └）", () => {
    const { container } = plain({
      expand: (r) =>
        r.id === "a" ? (
          <>
            <div>第一行</div>
            <div>第二行</div>
          </>
        ) : null,
    });
    const body = container.querySelector(".cb-table-expand-body");
    expect(body).toBeTruthy();
    expect(body?.children.length).toBe(2);
    expect(container.querySelector(".cb-table-guide")).toBeNull();
    expect(container.textContent).not.toContain("└");
  });

  it("展开内容为纯文本时包成一行", () => {
    const { container } = plain({ expand: (r) => (r.id === "a" ? "摘要" : null) });
    const body = container.querySelector(".cb-table-expand-body");
    expect(body?.children.length).toBe(1);
    expect(body?.textContent).toBe("摘要");
  });

  it("framed 默认 true；framed={false} 去掉外框以嵌入 Card", () => {
    const { container } = plain({});
    expect(container.querySelector(".cb-table")?.getAttribute("data-framed")).toBe("true");
    cleanup();
    const r = plain({ framed: false });
    expect(r.container.querySelector(".cb-table")?.getAttribute("data-framed")).toBe("false");
  });
});

describe("DataTable states", () => {
  it("loading draws skeleton bars under the header, the panel is aria-busy", () => {
    const { container } = plain({ state: "loading" });
    expect(
      container.querySelector("[data-empty='loading'] [data-part='skeleton-bar']"),
    ).toBeTruthy();
    expect(container.querySelector("[data-part='table']")?.getAttribute("aria-busy")).toBe("true");
  });
  it("empty", () => {
    plain({
      rows: [],
      empty: { title: "还没有数据", action: <button type="button">新建</button> },
    });
    expect(screen.getByText("还没有数据")).toBeTruthy();
    expect(screen.getByText("新建")).toBeTruthy();
  });
  it("noResults", async () => {
    const user = userEvent.setup();
    const onClear = vi.fn();
    plain({ rows: [], noResults: { description: "状态=失败", onClear } });
    expect(screen.getByText("没有符合条件的结果")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(onClear).toHaveBeenCalled();
  });
  it("error", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    plain({ state: "error", error: { code: "E_DB", requestId: "req1", onRetry } });
    expect(screen.getByRole("alert").querySelector("svg.cb-icon")).toBeTruthy();
    expect(screen.getByText(/E_DB/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /重试/ }));
    expect(onRetry).toHaveBeenCalled();
  });
});

describe("DataTable sort", () => {
  it("点击可排序表头调用 onChange asc", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    plain({ sort: { key: "n", dir: "asc", onChange } });
    await user.click(screen.getByRole("button", { name: /名称/ }));
    expect(onChange).toHaveBeenCalledWith("name", "asc");
  });
  it("当前排序列显示箭头与 aria-sort", () => {
    plain({ sort: { key: "name", dir: "desc", onChange: vi.fn() } });
    const th = screen.getByRole("columnheader", { name: /名称/ });
    expect(th.getAttribute("aria-sort")).toBe("descending");
    expect(th.querySelector("svg.cb-icon")).toBeTruthy();
  });
  it("asc shows the arrow-up icon", () => {
    plain({ sort: { key: "name", dir: "asc", onChange: vi.fn() } });
    const th = screen.getByRole("columnheader", { name: /名称/ });
    expect(th.getAttribute("aria-sort")).toBe("ascending");
    expect(th.querySelector("svg.cb-icon")).toBeTruthy();
  });
});

describe("DataTable fixes", () => {
  it("行重排后保持同一 DOM 节点与焦点", () => {
    const ui = (rs: Row[]) => (
      <DesignProvider locale="zh">
        <DataTable<Row> columns={columns} rows={rs} rowKey={(r) => r.id} label="t" />
      </DesignProvider>
    );
    const { rerender } = render(ui(rows));
    const before = screen.getByText("Beta").closest("tr") as HTMLElement;
    before.focus();
    rerender(ui([rows[2] as Row, rows[1] as Row, rows[0] as Row]));
    const after = screen.getByText("Beta").closest("tr") as HTMLElement;
    expect(after).toBe(before);
    expect(document.activeElement).toBe(before);
  });

  it("行复选框名称可区分，rowLabel 优先", () => {
    const sel = { selected: new Set<string>(), onChange: vi.fn() };
    const { rerender } = plain({ selection: sel });
    expect(screen.getByRole("checkbox", { name: "选择 Alpha" })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "选择 Beta" })).toBeTruthy();
    rerender(
      <DesignProvider locale="zh">
        <DataTable<Row>
          columns={columns}
          rows={rows}
          rowKey={(r) => r.id}
          label="t"
          selection={sel}
          rowLabel={(r) => `行${r.id}`}
        />
      </DesignProvider>,
    );
    expect(screen.getByRole("checkbox", { name: "选择 行a" })).toBeTruthy();
  });
});

describe("清理：行的 aria 状态、行内控件 roving tabindex、默认空文案", () => {
  it("选中行 aria-current=true；普通 <table> 的行不输出 aria-selected（勾选由行复选框表达）", () => {
    render(<Harness initial={["b"]} activeKey="c" />);
    const [ra, rb, rc] = screen.getAllByRole("row").slice(1);
    expect(rc?.getAttribute("aria-current")).toBe("true");
    expect(ra?.getAttribute("aria-current")).toBeNull();
    for (const r of [ra, rb, rc]) expect(r?.hasAttribute("aria-selected")).toBe(false);
    expect((within(rb as HTMLElement).getByRole("checkbox") as HTMLInputElement).checked).toBe(
      true,
    );
  });

  it("只有 Tab 停靠行的复选框与 ⋯ 在 Tab 顺序里；Tab 不在每行停留", async () => {
    const user = userEvent.setup();
    render(
      <>
        <Harness rowMenu={() => [{ label: "复制", onSelect() {} }]} />
        <button type="button">表格之后</button>
      </>,
    );
    const rows = screen.getAllByRole("row").slice(1);
    const boxes = rows.map((r) => within(r).getByRole("checkbox") as HTMLInputElement);
    const menus = rows.map((r) => within(r).getByRole("button", { name: "行操作" }));
    expect(boxes.map((b) => b.tabIndex)).toEqual([0, -1, -1]);
    expect(menus.map((b) => b.tabIndex)).toEqual([0, -1, -1]);
    // 全选 → 第一行 → 行复选框 → 行菜单 → 表格之后
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: "全选" }));
    await user.tab();
    expect(document.activeElement).toBe(rows[0]);
    await user.tab();
    expect(document.activeElement).toBe(boxes[0]);
    await user.tab();
    expect(document.activeElement).toBe(menus[0]);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "表格之后" }));
  });

  it("焦点移到另一行（含点击其复选框）后，该行的控件进入 Tab 顺序", async () => {
    const user = userEvent.setup();
    render(<Harness rowMenu={() => [{ label: "复制", onSelect() {} }]} />);
    const rows = screen.getAllByRole("row").slice(1);
    rows[0]?.focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(rows[1]);
    const box = (r?: HTMLElement) =>
      within(r as HTMLElement).getByRole("checkbox") as HTMLInputElement;
    expect(box(rows[1]).tabIndex).toBe(0);
    expect(box(rows[0]).tabIndex).toBe(-1);
    await user.click(box(rows[2]));
    expect(box(rows[2]).tabIndex).toBe(0);
    expect(rows[2]?.tabIndex).toBe(0);
  });

  it("rows=[] 且未给 empty / noResults：显示默认「暂无数据」", () => {
    plain({ rows: [] });
    expect(screen.getByText("暂无数据")).toBeTruthy();
  });

  it("英文默认文案 No data", () => {
    render(
      <DesignProvider locale="en">
        <DataTable<Row> columns={columns} rows={[]} rowKey={(r) => r.id} label="t" />
      </DesignProvider>,
    );
    expect(screen.getByText("No data")).toBeTruthy();
  });
});

describe("row grounds of a table inside a card", () => {
  it("rows paint their state through --cb-row-ground; a boxed table's ground is its box's", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/table.css"), "utf8");
    // A card, a form card and a property section: the panel; what floats (a dialog, a sheet, an
    // inline card): raised (spec §2.1, §6.6, §1 "One box is enough").
    expect(css).toMatch(
      /\.cb-card \.cb-table\[data-framed="false"\],\s*\.cb-form-section-fields \.cb-table\[data-framed="false"\],\s*\.cb-property-section \.cb-table\[data-framed="false"\] \{\s*--cb-table-ground: var\(--cb-panel\);/,
    );
    expect(css).toMatch(
      /\.cb-dialog \.cb-table\[data-framed="false"\],\s*\.cb-sheet \.cb-table\[data-framed="false"\],\s*\.cb-icard \.cb-table\[data-framed="false"\] \{\s*--cb-table-ground: var\(--cb-raised\);/,
    );
    expect(css).toMatch(/\.cb-table-row:hover \{\s*--cb-row-ground: var\(--cb-hover\);/);
    expect(css).toMatch(
      /\.cb-table-row\[data-state~="active"\] \{\s*--cb-row-ground: var\(--cb-accent-tint\);/,
    );
    // checked / disabled rows keep the ground (only the checkbox / text changes)
    expect(css).not.toMatch(/data-state~="(checked|disabled)"\] \{\s*--cb-row-ground/);
  });
});

describe("the table's empty state", () => {
  it("is centered in the table body, with the area's space.8 above and below", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/table.css"), "utf8");
    expect(css).not.toMatch(/data-empty="empty"\][^{]*\{[^}]*text-align: left/);
    expect(css).toMatch(
      /\.cb-table-empty \.cb-empty-state\[data-size="compact"\] \{[^}]*align-items: center;[^}]*text-align: center;/,
    );
  });
});

describe("CellTitle", () => {
  it("draws the initial tile, the name and the description, with full text in title", async () => {
    const { CellTitle } = await import("../src/index");
    const { container } = render(
      <CellTitle title="Acme Docs" description="检索文档" initial="A" />,
    );
    expect(container.querySelector(".cb-cell-initial")?.textContent).toBe("A");
    expect(screen.getByText("Acme Docs").getAttribute("title")).toBe("Acme Docs");
    expect(screen.getByText("检索文档").getAttribute("title")).toBe("检索文档");
  });
});

describe("DataTable semantics and the narrow controls (spec §6.6)", () => {
  const realMatchMedia = window.matchMedia;
  const phone = () => {
    window.matchMedia = ((q: string) => ({
      // the compact query (the complement of min-width 600) and the mobile sizes' compact part
      matches: q === "not all and (min-width: 600px)" || q === "(max-width: 599px)",
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  };
  afterEach(() => {
    window.matchMedia = realMatchMedia;
  });

  it("carries explicit table roles, so stacked rows keep their semantics", () => {
    const { container } = plain({ rowMenu: () => [{ label: "删除", onSelect: () => {} }] });
    expect(container.querySelector("table.cb-table-el")?.getAttribute("role")).toBe("table");
    for (const g of container.querySelectorAll(
      "table.cb-table-el > thead, table.cb-table-el > tbody",
    ))
      expect(g.getAttribute("role")).toBe("rowgroup");
    for (const r of container.querySelectorAll("table.cb-table-el tr"))
      expect(r.getAttribute("role")).toBe("row");
    for (const th of container.querySelectorAll("table.cb-table-el th"))
      expect(th.getAttribute("role")).toBe("columnheader");
    for (const td of container.querySelectorAll("table.cb-table-el td"))
      expect(td.getAttribute("role")).toBe("cell");
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual([
      "名称",
      "数量",
      "",
    ]);
  });

  it("wide: no narrow bar; the header sorts and selects all", () => {
    const onChange = vi.fn();
    render(<Harness sort={{ key: "name", dir: "asc", onChange }} />);
    expect(document.querySelector('[data-part="table-narrow-bar"]')).toBeNull();
    expect(screen.getByRole("button", { name: /名称/ })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "全选" })).toBeTruthy();
  });

  it("narrow: the header is text for screen readers; sort and select-all move to a bar above the rows", async () => {
    phone();
    const onChange = vi.fn();
    render(<Harness sort={{ key: "name", dir: "asc", onChange }} />);
    const bar = document.querySelector('[data-part="table-narrow-bar"]') as HTMLElement;
    expect(bar).not.toBeNull();
    // the header row stays in the tree (visually hidden), with no controls of its own
    const head = document.querySelector("table.cb-table-el > thead") as HTMLElement;
    expect(within(head).queryByRole("button")).toBeNull();
    expect(within(head).queryByRole("checkbox")).toBeNull();
    expect(within(head).getByRole("columnheader", { name: "名称" })).toBeTruthy();
    const user = userEvent.setup();
    // select all
    await user.click(within(bar).getByRole("checkbox", { name: "全选" }));
    expect(screen.getByText("已选 3 项")).toBeTruthy();
    // sort: the sortable columns, each way
    const select = within(bar).getByRole("combobox", { name: "排序" }) as HTMLButtonElement;
    await user.click(select);
    const list = await screen.findByRole("listbox", { name: "排序" });
    expect(
      within(list)
        .getAllByRole("option")
        .map((r) => r.getAttribute("data-value")),
    ).toEqual(["name:asc", "name:desc"]);
    expect(select.value).toBe("name:asc");
    await user.click(within(list).getByRole("option", { name: "名称 降序" }));
    expect(onChange).toHaveBeenCalledWith("name", "desc");
  });

  it("narrow: no bar when there is nothing to sort or select", () => {
    phone();
    plain({});
    expect(document.querySelector('[data-part="table-narrow-bar"]')).toBeNull();
  });
});

it("ignores held and composing keys when opening a row", () => {
  const open = vi.fn();
  render(<Harness onOpen={open} />);
  const row = screen.getByText("Alpha").closest("tr") as HTMLElement;
  fireEvent.keyDown(row, { key: "Enter", isComposing: true });
  fireEvent.keyDown(row, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(row, { key: "Enter", repeat: true });
  fireEvent.keyDown(row, { key: " ", repeat: true });
  expect(open).not.toHaveBeenCalled();
  expect((within(row).getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  fireEvent.keyDown(row, { key: "Enter" });
  expect(open).toHaveBeenCalledOnce();
});

it("prevents repeated Enter from toggling the table sort", () => {
  plain({ sort: { key: "name", dir: "asc", onChange: vi.fn() } });
  const sort = screen.getByText("名称").closest("button") as HTMLElement;
  expect(fireEvent.keyDown(sort, { key: "Enter", repeat: true })).toBe(false);
});
