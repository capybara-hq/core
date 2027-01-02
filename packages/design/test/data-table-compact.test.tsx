import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Column,
  DataTable,
  DesignProvider,
  type NativeHandlers,
  PersonName,
  Select,
} from "../src/index";
import { css, parseCss } from "./css-rules";
import { renderAtClass } from "./width";

const real = window.matchMedia;
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  window.matchMedia = real;
});

type Row = { id: string; name: string; role: string; email: string; state: string; on: boolean };
const ROWS: Row[] = [
  { id: "a", name: "Ada", role: "Owner", email: "ada@x.io", state: "Active", on: true },
  { id: "b", name: "Bo", role: "Member", email: "bo@x.io", state: "Invited", on: false },
];

const col = (key: string, header: string, compact?: Column<Row>["compact"]): Column<Row> => ({
  key,
  header,
  cell: (r) => String(r[key as keyof Row]),
  ...(compact ? { compact } : {}),
});

const declared: Column<Row>[] = [
  col("name", "Name", "title"),
  col("role", "Role", "subtitle"),
  col("email", "Email", "meta"),
  col("state", "State", "trailing"),
  col("id", "Id", "hidden"),
];
const plain: Column<Row>[] = [col("name", "Name"), col("role", "Role"), col("email", "Email")];

const base = { rows: ROWS, rowKey: (r: Row) => r.id, label: "Members" };

describe("DataTable grouped rows", () => {
  it.each([320, 599, 600, 720])("keeps role selectors dense at %i px", (width) => {
    const columns: Column<Row>[] = [
      col("name", "Name", "title"),
      {
        ...col("role", "Role", "trailing"),
        cell: (row) => (
          <Select
            aria-label={row.name}
            value={row.role}
            options={[{ value: row.role, label: row.role }]}
            onChange={() => {}}
          />
        ),
      },
    ];
    const { container } = renderAtClass(width, <DataTable {...base} columns={columns} />);
    const selectors = container.querySelectorAll('[data-part="select"]');
    expect(selectors).toHaveLength(ROWS.length);
    for (const selector of selectors) expect(selector.getAttribute("data-density")).toBe("dense");
  });

  it("keeps title and trailing column names without duplicating accessible headers", () => {
    const { container, resize } = renderAtClass(
      320,
      <DataTable {...base} columns={declared} compactLabels="columns" rowMenu={() => []} />,
    );
    const table = container.querySelector('[data-labels="columns"]');
    expect(table?.querySelector('[data-column="title"]')?.textContent).toBe("Name");
    expect(table?.querySelector('[data-column="trailing"]')?.textContent).toBe("State");
    expect(screen.getAllByRole("columnheader")).toHaveLength(5);
    resize(600);
    expect(container.querySelector('[data-labels="columns"]')).toBeNull();
  });

  it("names secondary values inline and leaves empty values blank", () => {
    const { container } = renderAtClass(
      320,
      <DataTable
        {...base}
        columns={declared}
        compactLabels="fields"
        rows={ROWS.slice(0, 1).map((row) => ({ ...row, email: "" }))}
      />,
    );
    const labels = container.querySelectorAll('[data-part="compact-label"]');
    expect(Array.from(labels, (label) => label.textContent)).toEqual(["Role"]);
    expect(labels[0]?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector('[data-part="compact-meta"]')?.textContent).toBe("");
  });

  it.each(["contextmenu", "touch"])(
    "leaves %s on a portalled email to the browser",
    async (gesture) => {
      const user = userEvent.setup();
      const columns: Column<Row>[] = [
        {
          ...col("name", "Name", "title"),
          cell: (row) => (
            <PersonName name={row.name} size={24} avatarUrl={null} details={{ email: row.email }} />
          ),
        },
      ];
      renderAtClass(
        320,
        <DataTable
          {...base}
          columns={columns}
          rowMenu={() => [{ label: "Remove", onSelect: vi.fn() }]}
        />,
      );
      await user.click(screen.getByRole("button", { name: "Ada" }));
      const email = screen.getByText("ada@x.io");
      if (gesture === "contextmenu") {
        expect(fireEvent.contextMenu(email)).toBe(true);
      } else {
        vi.useFakeTimers();
        fireEvent(
          email,
          Object.assign(new MouseEvent("pointerdown", { bubbles: true }), { pointerType: "touch" }),
        );
        act(() => vi.advanceTimersByTime(500));
        fireEvent.pointerUp(email);
      }
      expect(screen.queryByText("Remove")).toBeNull();
    },
  );

  it("declared columns map to title subtitle trailing at 390", () => {
    const { container } = renderAtClass(
      390,
      <DataTable {...base} columns={declared} onOpen={() => {}} />,
    );
    const row = container.querySelector<HTMLElement>('[data-row-key="a"]');
    expect(row?.querySelector("[data-part=compact-title]")?.textContent).toBe("Ada");
    expect(row?.querySelector("[data-part=compact-subtitle]")?.textContent).toBe("Owner");
    expect(row?.querySelector("[data-part=compact-meta]")?.textContent).toBe("ada@x.io");
    expect(row?.querySelector("[data-part=compact-trailing]")?.textContent).toBe("Active");
    expect(row?.querySelector("[data-part=compact-chevron]")).not.toBeNull();
    expect(container.querySelector("table")).toBeNull();
  });

  it("joins several subtitle columns with a middle dot", () => {
    const cols = [
      col("name", "Name", "title"),
      col("role", "Role", "subtitle"),
      col("email", "Email", "subtitle"),
    ];
    const { container } = renderAtClass(390, <DataTable {...base} columns={cols} />);
    expect(container.querySelector("[data-part=compact-subtitle]")?.textContent).toBe(
      "Owner · ada@x.io",
    );
    expect(container.querySelector("[data-part=compact-chevron]")).toBeNull();
  });

  it("the first column is the title when none declares it, and a lead is drawn", () => {
    const cols = [col("name", "Name"), col("role", "Role", "subtitle")];
    const { container } = renderAtClass(
      390,
      <DataTable
        {...base}
        columns={cols}
        compactLead={(r) => <i data-testid="lead">{r.name[0]}</i>}
      />,
    );
    expect(container.querySelector("[data-part=compact-title]")?.textContent).toBe("Ada");
    expect(screen.getAllByTestId("lead")).toHaveLength(2);
    expect(container.querySelector('[data-row-key="a"]')?.getAttribute("data-lead")).toBe("true");
  });

  it("hidden column is not drawn at 390", () => {
    const { container } = renderAtClass(390, <DataTable {...base} columns={declared} />);
    const row = container.querySelector('[data-row-key="a"]') as HTMLElement;
    // the id column ("a") is declared hidden: only the title, subtitle, meta and trailing text remain
    expect(row.textContent).toBe("AdaOwnerada@x.ioActive");
  });

  it("undeclared table keeps stacked label value rows", () => {
    const { container } = renderAtClass(390, <DataTable {...base} columns={plain} />);
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelector("[data-part=compact-row]")).toBeNull();
    expect(container.querySelector('td[data-label="Role"]')).not.toBeNull();
  });

  it("declared table keeps the table at 1440", () => {
    const { container } = renderAtClass(1440, <DataTable {...base} columns={declared} />);
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelector("[data-part=compact-row]")).toBeNull();
  });

  it("selection checkboxes are not mounted at 390", () => {
    const selection = { selected: new Set(["a"]), onChange: () => {} };
    const { container } = renderAtClass(
      390,
      <DataTable
        {...base}
        columns={declared}
        selection={selection}
        bulkActions={() => <b>bulk</b>}
      />,
    );
    expect(container.querySelector('input[type="checkbox"], [role="checkbox"]')).toBeNull();
    expect(container.querySelector(".cb-table-bulk")).toBeNull();
    expect(container.querySelector(".cb-table-narrow-bar")).toBeNull();
  });

  it("selection stays at 1440", () => {
    const selection = { selected: new Set(["a"]), onChange: () => {} };
    const { container } = renderAtClass(
      1440,
      <DataTable
        {...base}
        columns={declared}
        selection={selection}
        bulkActions={() => <b>bulk</b>}
      />,
    );
    expect(container.querySelector(".cb-table-bulk")).not.toBeNull();
  });

  it("contextmenu opens rowMenu items", () => {
    const run = vi.fn();
    const { container } = renderAtClass(
      390,
      <DataTable
        {...base}
        columns={declared}
        rowMenu={() => [{ label: "Remove", onSelect: run }]}
      />,
    );
    expect(screen.queryByText("Remove")).toBeNull();
    const row = container.querySelector<HTMLElement>('[data-row-key="a"]') as HTMLElement;
    act(() => {
      fireEvent.contextMenu(row);
    });
    expect(screen.getByText("Remove")).not.toBeNull();
    // the sheet is titled with the row name: the row and the sheet both show it
    expect(screen.getAllByText("Ada")).toHaveLength(2);
  });

  it("a row click opens the row, but not from an interactive trailing cell", () => {
    const onOpen = vi.fn();
    const cols: Column<Row>[] = [
      col("name", "Name", "title"),
      {
        ...col("on", "On", "trailing"),
        interactive: true,
        cell: () => <button type="button">sw</button>,
      },
    ];
    const { container } = renderAtClass(
      390,
      <DataTable {...base} columns={cols} onOpen={onOpen} />,
    );
    fireEvent.click(screen.getAllByText("sw")[0] as HTMLElement);
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(container.querySelector('[data-row-key="a"]') as HTMLElement);
    expect(onOpen).toHaveBeenCalledWith(ROWS[0]);
  });

  it("an interactive column that is not trailing is not drawn", () => {
    const cols: Column<Row>[] = [
      col("name", "Name", "title"),
      {
        ...col("on", "On", "subtitle"),
        interactive: true,
        cell: () => <button type="button">sw</button>,
      },
    ];
    renderAtClass(390, <DataTable {...base} columns={cols} />);
    expect(screen.queryByText("sw")).toBeNull();
  });

  it("two trailing columns throw in development", () => {
    const cols = [
      col("name", "Name", "title"),
      col("role", "Role", "trailing"),
      col("email", "Email", "trailing"),
    ];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => renderAtClass(390, <DataTable {...base} columns={cols} />)).toThrow(/trailing/);
    err.mockRestore();
  });

  it("a first column that declares hidden is not the title; the first unroled column is", () => {
    const cols = [col("id", "Id", "hidden"), col("name", "Name"), col("role", "Role", "subtitle")];
    const { container } = renderAtClass(390, <DataTable {...base} columns={cols} />);
    const row = container.querySelector('[data-row-key="a"]') as HTMLElement;
    expect(row.querySelector("[data-part=compact-title]")?.textContent).toBe("Ada");
    expect(row.textContent).toBe("AdaOwner");
  });

  it("a first column that declares another role is drawn once, in that role", () => {
    const cols = [col("role", "Role", "subtitle"), col("name", "Name")];
    const { container } = renderAtClass(390, <DataTable {...base} columns={cols} />);
    const row = container.querySelector('[data-row-key="a"]') as HTMLElement;
    expect(row.querySelector("[data-part=compact-title]")?.textContent).toBe("Ada");
    expect(row.textContent).toBe("AdaOwner");
  });

  it("a column without a role is not drawn when others declare one", () => {
    const cols = [col("name", "Name", "title"), col("role", "Role"), col("email", "Email", "meta")];
    const { container } = renderAtClass(390, <DataTable {...base} columns={cols} />);
    const row = container.querySelector('[data-row-key="a"]') as HTMLElement;
    expect(row.textContent).toBe("Adaada@x.io");
  });

  it("keeps the table, header and row roles for assistive tech", () => {
    renderAtClass(390, <DataTable {...base} columns={declared} />);
    const table = screen.getByRole("table", { name: "Members" });
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual(["Name", "Role", "Email", "State"]);
    // the header row and one row per record
    expect(within(table).getAllByRole("row")).toHaveLength(1 + ROWS.length);
    expect(within(table).getAllByRole("rowgroup")).toHaveLength(2);
  });

  it("the grouped rows are one rounded box", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/table.css"), "utf8");
    const rule =
      /\.cb-table\[data-framed="true"\] > \.cb-table-box \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("border-radius: var(--cb-radius-md);");
  });

  const touch = (type: string, el: Element, x = 10, y = 10) =>
    fireEvent(
      el,
      Object.assign(
        new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }),
        {
          pointerType: "touch",
        },
      ),
    );
  const menu = () => [{ label: "Remove", onSelect: () => {} }];

  it("a 500 ms touch opens the sheet and a 12 px move cancels it", () => {
    vi.useFakeTimers();
    const { container } = renderAtClass(
      390,
      <DataTable {...base} columns={declared} rowMenu={menu} />,
    );
    const row = container.querySelector('[data-row-key="a"]') as HTMLElement;
    touch("pointerdown", row);
    act(() => vi.advanceTimersByTime(499));
    expect(screen.queryByText("Remove")).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByText("Remove")).not.toBeNull();
    touch("pointerup", row);
    cleanup();
    const second = renderAtClass(390, <DataTable {...base} columns={declared} rowMenu={menu} />);
    const r2 = second.container.querySelector('[data-row-key="b"]') as HTMLElement;
    touch("pointerdown", r2, 10, 10);
    touch("pointermove", r2, 10, 22);
    act(() => vi.advanceTimersByTime(600));
    touch("pointerup", r2);
    expect(screen.queryByText("Remove")).toBeNull();
  });

  it("an open sheet stays mounted when the window leaves compact", () => {
    const { container, resize } = renderAtClass(
      390,
      <DataTable {...base} columns={declared} rowMenu={menu} />,
    );
    act(() => {
      fireEvent.contextMenu(container.querySelector('[data-row-key="a"]') as HTMLElement);
    });
    expect(screen.getByText("Remove")).not.toBeNull();
    resize(1440);
    expect(screen.getByText("Remove")).not.toBeNull();
  });

  it("one header per slot, and every row draws every declared slot's cell, empty or not", () => {
    const rows: Row[] = [{ ...(ROWS[0] as Row), role: "", email: "" }, ROWS[1] as Row];
    const cols = [
      col("name", "Name", "title"),
      col("role", "Role", "subtitle"),
      col("email", "Email", "subtitle"),
      col("state", "State", "meta"),
    ];
    renderAtClass(390, <DataTable {...base} rows={rows} columns={cols} />);
    const table = screen.getByRole("table", { name: "Members" });
    const [head, ...body] = within(table).getAllByRole("row");
    expect(
      within(head as HTMLElement)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual(["Name", "Role · Email", "State"]);
    expect(
      body.map((r) =>
        within(r)
          .getAllByRole("cell")
          .map((c) => c.textContent),
      ),
    ).toEqual([
      ["Ada", "", "Active"],
      ["Bo", "Member · bo@x.io", "Invited"],
    ]);
  });

  it("a row that opens nothing but has a menu draws one ⋯ button that opens the sheet", () => {
    renderAtClass(390, <DataTable {...base} columns={declared} rowMenu={menu} />);
    const table = screen.getByRole("table", { name: "Members" });
    const [head, first] = within(table).getAllByRole("row");
    // the actions column has a header so the cells stay aligned
    expect(within(head as HTMLElement).getAllByRole("columnheader")).toHaveLength(5);
    // each ⋯ names its row, as the sidebar's does
    const more = within(first as HTMLElement).getByRole("button", { name: "行操作：Ada" });
    expect(within(table).getByRole("button", { name: "行操作：Bo" })).toBeTruthy();
    expect(within(table).getAllByRole("button", { name: /^行操作：/ })).toHaveLength(ROWS.length);
    expect(screen.queryByText("Remove")).toBeNull();
    act(() => {
      fireEvent.click(more);
    });
    expect(screen.getByText("Remove")).not.toBeNull();
  });

  it("opens the focused row's actions with Shift+F10 at 320 without opening its detail", async () => {
    const onOpen = vi.fn();
    const run = vi.fn();
    renderAtClass(
      320,
      <DataTable
        {...base}
        columns={declared}
        rowMenu={(r) => [{ label: "Remove", onSelect: () => run(r.id) }]}
        onOpen={onOpen}
      />,
    );
    const row = screen.getByRole("row", { name: /Ada/ });
    row.focus();
    const user = userEvent.setup();
    await user.keyboard("{Shift>}{F10}{/Shift}");
    await user.click(screen.getByText("Remove"));
    expect(run).toHaveBeenCalledWith("a");
    expect(onOpen).not.toHaveBeenCalled();
  });

  it.each([false, true])("a row that opens keeps its empty menu cell (summary %s)", (summary) => {
    renderAtClass(
      390,
      <DataTable
        {...base}
        columns={declared}
        rowMenu={menu}
        onOpen={() => {}}
        {...(summary ? { compactSummary: true, compactLead: (row: Row) => row.id } : {})}
      />,
    );
    const table = screen.getByRole("table", { name: "Members" });
    expect(within(table).queryByRole("button", { name: /^行操作/ })).toBeNull();
    const [, first] = within(table).getAllByRole("row");
    expect(within(first as HTMLElement).getAllByRole("cell")).toHaveLength(5);
  });

  it("the sheet title is the title cell, not the first column", () => {
    const cols = [col("id", "Id", "hidden"), col("name", "Name", "title")];
    const { container } = renderAtClass(390, <DataTable {...base} columns={cols} rowMenu={menu} />);
    act(() => {
      fireEvent.contextMenu(container.querySelector('[data-row-key="a"]') as HTMLElement);
    });
    const sheet = document.querySelector('[data-part="action-sheet"]') as HTMLElement;
    expect(within(sheet).getByText("Ada")).not.toBeNull();
    expect(within(sheet).queryByText("a")).toBeNull();
  });

  it("an interactive column is never the title fallback; an interactive declared title does not open", () => {
    const onOpen = vi.fn();
    const sw: Column<Row> = {
      ...col("on", "On"),
      interactive: true,
      cell: () => <button type="button">sw</button>,
    };
    const first = renderAtClass(
      390,
      <DataTable {...base} columns={[sw, col("name", "Name"), col("role", "Role", "meta")]} />,
    );
    expect(first.container.querySelector("[data-part=compact-title]")?.textContent).toBe("Ada");
    cleanup();
    renderAtClass(
      390,
      <DataTable
        {...base}
        columns={[{ ...sw, compact: "title" }, col("role", "Role", "meta")]}
        onOpen={onOpen}
      />,
    );
    fireEvent.click(screen.getAllByText("sw")[0] as HTMLElement);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("native shell: a native sheet up, rotating out of compact and back calls menu once", async () => {
    let settle: (v: string | null) => void = () => {};
    const nativeMenu = vi.fn<NonNullable<NativeHandlers["menu"]>>(
      () =>
        new Promise<string | null>((r) => {
          settle = r;
        }),
    );
    const { container, resize } = renderAtClass(
      390,
      <DesignProvider locale="zh" native={{ menu: nativeMenu }}>
        <DataTable {...base} columns={declared} rowMenu={menu} />
      </DesignProvider>,
    );
    act(() => {
      fireEvent.contextMenu(container.querySelector('[data-row-key="a"]') as HTMLElement);
    });
    await act(async () => {});
    expect(nativeMenu).toHaveBeenCalledTimes(1);
    resize(1440);
    await act(async () => {});
    expect(document.querySelector('[data-part="action-sheet"]')).toBeNull();
    resize(390);
    await act(async () => {});
    expect(nativeMenu).toHaveBeenCalledTimes(1);
    await act(async () => settle(null));
  });
});

describe("DataTable compact rows with a lead are exactly 64", () => {
  it("the title and the lines under it take half the lead each", () => {
    const rules = parseCss(css("table.css")).filter((r) => r.at === null);
    const half = "calc(var(--cb-grouped-lead) / 2)";
    const rule = rules.find((r) =>
      r.selector.includes('.cb-table-compact-row[data-lead="true"] .cb-table-compact-title'),
    );
    for (const part of ["title", "subtitle", "meta"]) {
      expect(rule?.selector).toContain(`.cb-table-compact-${part}`);
    }
    expect(rule?.decls["line-height"]).toBe(half);
  });
});

describe("DataTable compactOnly columns", () => {
  const cols: Column<Row>[] = [
    col("name", "Name", "title"),
    { ...col("role", "Role", "subtitle"), compactOnly: true, sortable: true },
    col("email", "Email", "meta"),
  ];

  it("the wide table draws no header, cell or sort entry for it", () => {
    const { container } = renderAtClass(
      1280,
      <DataTable {...base} columns={cols} sort={{ key: "name", dir: "asc", onChange: () => {} }} />,
    );
    const headers = [...container.querySelectorAll("th")].map((h) => h.textContent);
    expect(headers).toEqual(["Name", "Email"]);
    expect(container.textContent).not.toContain("Owner");
  });

  it("a sortable compactOnly column is not in the compact sort select", async () => {
    const sortable: Column<Row>[] = [
      { ...col("name", "Name", "title"), sortable: true },
      { ...col("role", "Role", "subtitle"), compactOnly: true, sortable: true },
      col("email", "Email", "meta"),
    ];
    const { container } = renderAtClass(
      390,
      <DataTable
        {...base}
        columns={sortable}
        sort={{ key: "name", dir: "asc", onChange: () => {} }}
      />,
    );
    const bar = container.querySelector<HTMLElement>('[data-part="table-narrow-bar"]');
    expect(bar).not.toBeNull();
    await userEvent.click(within(bar as HTMLElement).getByRole("combobox"));
    const list = await screen.findByRole("listbox");
    expect(
      within(list)
        .getAllByRole("option")
        .map((r) => r.getAttribute("data-value")),
    ).toEqual(["name:asc", "name:desc"]);
  });

  it("the grouped rows draw it in its role", () => {
    const { container } = renderAtClass(390, <DataTable {...base} columns={cols} />);
    const row = container.querySelector<HTMLElement>('[data-row-key="a"]');
    expect(row?.querySelector("[data-part=compact-subtitle]")?.textContent).toBe("Owner");
  });

  it("requires a compact role other than hidden", () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const bad = (compact?: Column<Row>["compact"]): Column<Row>[] => [
      col("name", "Name", "title"),
      { ...col("role", "Role", compact), compactOnly: true },
    ];
    expect(() => renderAtClass(1280, <DataTable {...base} columns={bad("hidden")} />)).toThrow(
      /compactOnly/,
    );
    expect(() => renderAtClass(1280, <DataTable {...base} columns={bad()} />)).toThrow(
      /compactOnly/,
    );
    quiet.mockRestore();
  });
});

it("keeps summary fields and the trailing status with a compact lead and a row action", () => {
  const { container } = renderAtClass(
    320,
    <DataTable
      {...base}
      columns={declared}
      compactSummary
      compactLead={(r) => r.id}
      onOpen={() => {}}
    />,
  );
  const table = container.querySelector('[data-part="table-compact"]');
  expect(table?.getAttribute("data-summary")).toBe("true");
  expect(table?.textContent).toContain("ada@x.io");
  expect(table?.textContent).toContain("Active");
});

it("wraps linked identities and package names inside compact rows", () => {
  const rules = parseCss(css("table.css"));
  const identity = ".cb-table-compact-title > .cb-text-link";
  expect(rules.find((r) => r.selector === identity)?.decls["max-width"]).toBe("100%");
  for (const selector of [
    identity,
    `${identity} :is(.cb-cell-title-name, .cb-cell-title-desc)`,
    ".cb-table-compact-meta .cb-text-link",
  ]) {
    expect(rules.find((r) => r.selector === selector)?.decls).toMatchObject({
      "white-space": "normal",
      "overflow-wrap": "anywhere",
    });
  }
});

it("ignores held and composing keys when opening a row", () => {
  const open = vi.fn();
  const { container } = renderAtClass(
    390,
    <DataTable {...base} columns={[col("name", "Name", "title")]} onOpen={open} />,
  );
  const row = container.querySelector('[data-row-key="a"]') as HTMLElement;
  fireEvent.keyDown(row, { key: "Enter", isComposing: true });
  fireEvent.keyDown(row, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(row, { key: "Enter", repeat: true });
  fireEvent.keyDown(row, { key: " ", repeat: true });
  expect(open).not.toHaveBeenCalled();
  fireEvent.keyDown(row, { key: "Enter" });
  expect(open).toHaveBeenCalledOnce();
});
