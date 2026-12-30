// ListPage `filters` with several controls (design spec §5.1 "Filters"): one wrapping row from
// 600, one control per line in the compact Filter sheet.
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  Button,
  CompactFilters,
  DataTable,
  DesignProvider,
  InlineFilterGroup,
  ListPage,
  Select,
  Stack,
  WideFilters,
} from "../src/index";
import { css, parseCss } from "./css-rules";
import { renderAtClass } from "./width";

const realMatchMedia = window.matchMedia;
afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
});

const filters = (
  <>
    <Select
      aria-label="时间"
      defaultValue="7d"
      options={[
        { value: "7d", label: "最近 7 天" },
        { value: "all", label: "全部时间" },
      ]}
    />
    <Select aria-label="操作者" options={[{ value: "", label: "全部操作者" }]} />
    <Button variant="ghost">清除筛选</Button>
  </>
);

const page = () => (
  <ListPage
    header={{ path: [{ label: "审计日志" }], title: "审计日志" }}
    filters={filters}
    filterCount={1}
  >
    <div />
  </ListPage>
);

it("keeps inline filter focus local to each toolbar while resizing", () => {
  function group(label: string) {
    const field = <Select aria-label={label} options={[{ value: "", label }]} />;
    return (
      <InlineFilterGroup>
        <WideFilters filters={field} />
        <CompactFilters inline filters={field} />
      </InlineFilterGroup>
    );
  }
  const { resize } = renderAtClass(
    390,
    <Stack>
      {group("Organization")}
      <input aria-label="Search" />
      {group("Status")}
    </Stack>,
  );
  function triggers() {
    const buttons = screen.getAllByRole("button", { name: "筛选" });
    const [organization, status] = buttons;
    if (buttons.length !== 2 || !organization || !status) {
      throw new Error(`Expected two filter triggers, found ${buttons.length}`);
    }
    return { organization, status };
  }
  fireEvent.click(triggers().status);
  resize(600);
  expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Status" }));
  resize(599);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(triggers().status);

  triggers().organization.focus();
  resize(840);
  expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Organization" }));
  const search = screen.getByRole("textbox", { name: "Search" });
  search.focus();
  resize(390);
  expect(document.activeElement).toBe(search);
});

describe("ListPage filter row", () => {
  const rules = parseCss(css("list-page.css")).filter((r) => r.at === "(min-width: 600px)");
  const frame = rules.find((r) => r.decls.background === "var(--cb-panel)");
  const inner = rules.find((r) => r.decls.border === "0");
  it.each([false, true])(
    "shares one frame with the table and pager (refresh row: %s)",
    (refresh) => {
      const table = (
        <DataTable
          label="Events"
          columns={[{ key: "id", header: "ID", cell: (id) => id }]}
          rows={["event"]}
          rowKey={(id) => id}
          paging={{ page: 1, size: 20, total: 21, onPage: () => {}, onSize: () => {} }}
        />
      );
      const list = (
        <ListPage header={{ path: [], title: "Audit" }} filters={filters}>
          {refresh ? (
            <Stack>
              <Stack direction="row">
                <Button>Refresh</Button>
              </Stack>
              {table}
            </Stack>
          ) : (
            table
          )}
        </ListPage>
      );
      const server = document.createElement("div");
      server.innerHTML = renderToString(<DesignProvider locale="zh">{list}</DesignProvider>);
      expect(server.querySelector('.cb-list-records > [data-class-form="compact"]')).toBeTruthy();
      const hydrated = renderAtClass(768, list).container;
      expect(hydrated.querySelector('.cb-list-records > [data-class-form="compact"]')).toBeNull();
      expect(frame?.decls.display).toBe("block");
      const inset = rules.find((r) => r.decls.padding === "var(--cb-space-1) var(--cb-space-3)");
      for (const container of [server, hydrated]) {
        const surface = container.querySelector(frame?.selector ?? "missing");
        expect(surface?.querySelector(".cb-list-filters")).toBeTruthy();
        expect(container.querySelector(inset?.selector ?? "missing")).toBe(
          surface?.querySelector(".cb-list-filters"),
        );
        expect(surface?.querySelector(".cb-pagination")).toBeTruthy();
        expect(inner).toBeDefined();
        expect(container.querySelector(inner?.selector ?? "missing")).toBe(
          container.querySelector(".cb-table-box"),
        );
      }
    },
  );

  it("keeps search selection separate from the list scope and the field filters", () => {
    const { resize } = renderAtClass(
      840,
      <ListPage
        header={{
          path: [],
          title: "Audit",
          search: { label: "Search", value: "design", onChange: () => {} },
        }}
        filters={filters}
        scope={{
          label: "Source",
          value: "all",
          options: [{ label: "All", value: "all" }],
          onChange: () => {},
        }}
      >
        <div />
      </ListPage>,
    );
    const search = () => screen.getByRole<HTMLInputElement>("searchbox");
    search().focus();
    fireEvent.keyDown(search(), { key: "ArrowLeft" });
    search().setSelectionRange(1, 4, "backward");
    for (const width of [390, 840]) {
      resize(width);
      expect(document.activeElement).toBe(search());
      expect(search().selectionStart).toBe(1);
      expect(search().selectionEnd).toBe(4);
      expect(search().selectionDirection).toBe("backward");
    }
    resize(390);
    fireEvent.click(screen.getByRole("button", { name: /^筛选/ }));
    resize(840);
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "时间" }));
  });

  it("leaves unframed tables on the page ground", () => {
    const { container } = renderAtClass(
      768,
      <ListPage header={{ path: [], title: "Audit" }} filters={filters}>
        <DataTable label="Events" columns={[]} rows={[]} rowKey={() => ""} framed={false} />
      </ListPage>,
    );
    expect(container.querySelector(frame?.selector ?? "missing")).toBeNull();
    expect(container.querySelector(inner?.selector ?? "missing")).toBeNull();
  });

  it("from 600 the controls are direct items of the one filter row", () => {
    const { container } = renderAtClass(768, page());
    const row = container.querySelector<HTMLElement>(".cb-list-filters") as HTMLElement;
    expect(row).not.toBeNull();
    expect(container.querySelector(frame?.selector ?? "missing")).toBeNull();
    expect(within(row).getByRole("combobox", { name: "时间" })).toBeTruthy();
    expect(within(row).getByRole("combobox", { name: "操作者" })).toBeTruthy();
    expect(within(row).getByRole("button", { name: "清除筛选" })).toBeTruthy();
  });

  it("below 600 they are in the Filter sheet's fields", () => {
    renderAtClass(390, page());
    fireEvent.click(screen.getByRole("button", { name: /^筛选/ }));
    const fields = document.querySelector<HTMLElement>(".cb-body-filter-fields") as HTMLElement;
    expect(within(fields).getByRole("combobox", { name: "时间" })).toBeTruthy();
    expect(within(fields).getByRole("button", { name: "清除筛选" })).toBeTruthy();
  });

  it("the row wraps, space.2 apart, aligned to the end; the sheet stacks them at full width", () => {
    const rules = parseCss(css("templates.css")).filter((r) => r.at === null);
    const row = rules.find((r) => r.selector === ".cb-list-filters:not(.cb-list-scope)");
    expect(row?.decls).toMatchObject({
      display: "flex",
      "flex-wrap": "wrap",
      "align-items": "flex-end",
      gap: "var(--cb-space-2)",
    });
    // a select in the row stops at 240 (its value cut in the trigger); the sheet's stay full width
    const select = rules.find((r) => r.selector === ".cb-list-filters .cb-select-root");
    expect(select?.decls).toMatchObject({ "max-width": "240px" });
    expect(
      rules.some(
        (r) => r.selector.includes("cb-body-filter-fields") && r.selector.includes("cb-select"),
      ),
    ).toBe(false);
    const sheet = rules.find((r) => r.selector.includes(".cb-body-filter-fields > .cb-stack"));
    expect(sheet?.decls).toMatchObject({
      display: "flex",
      "flex-direction": "column",
      "align-items": "stretch",
    });
  });
});
