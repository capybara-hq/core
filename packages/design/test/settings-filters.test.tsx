// SettingsPage `filters` (design spec §5.8 "Filters"): the field filters ListPage takes, through
// the same shared parts: one wrapping row in the content column from 600, the Filter button with
// the active count and its bottom sheet below 600.
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Button, Select, SettingsPage } from "../src/index";
import { renderAtClass } from "./width";

const realMatchMedia = window.matchMedia;
afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
});

const page = (loading = false, before?: ReactNode) => (
  <SettingsPage
    header={{ path: [{ label: "审计日志" }], title: "审计日志", description: "本组织内的操作。" }}
    nav={[{ group: "组织", items: [{ id: "audit", label: "审计日志", href: "/settings/audit" }] }]}
    activeNav="audit"
    filters={
      <>
        {before}
        <Select aria-label="时间" options={[{ value: "", label: "全部时间" }]} />
        <Select aria-label="操作者" options={[{ value: "", label: "全部操作者" }]} />
        <Button variant="ghost">清除筛选</Button>
      </>
    }
    filterCount={2}
    {...(loading ? { loading: { sections: [{ fields: 2 }] } } : {})}
  >
    <div data-testid="table" />
  </SettingsPage>
);

describe("SettingsPage filters", () => {
  it("from 600: one row in the content column, after the description and before the children", () => {
    const { container } = renderAtClass(768, page());
    const content = container.querySelector(".cb-settings-content") as HTMLElement;
    const row = content.querySelector<HTMLElement>(".cb-list-filters") as HTMLElement;
    expect(row).not.toBeNull();
    expect(within(row).getByRole("combobox", { name: "时间" })).toBeTruthy();
    expect(within(row).getByRole("button", { name: "清除筛选" })).toBeTruthy();
    const description = content.querySelector(".cb-settings-description") as HTMLElement;
    const table = screen.getByTestId("table");
    expect(
      description.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(row.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // no compact Filter button from 600
    expect(screen.queryByRole("button", { name: /^筛选/ })).toBeNull();
  });

  it("below 600: the 筛选 button with the count opens the sheet holding the filters", () => {
    const { container } = renderAtClass(390, page());
    const row = container.querySelector(".cb-list-filters");
    expect(row?.querySelector("[role=combobox]")).toBeNull();
    const button = screen.getByRole("button", { name: /^筛选/ });
    expect(row?.querySelector('[data-part="body-filter-tools"]')?.contains(button)).toBe(true);
    expect(within(button).getByText("2")).toBeTruthy();
    expect(button.closest(".cb-settings-content")).not.toBeNull();
    fireEvent.click(button);
    const fields = document.querySelector<HTMLElement>(".cb-body-filter-fields") as HTMLElement;
    expect(within(fields).getByRole("combobox", { name: "操作者" })).toBeTruthy();
    expect(within(fields).getByRole("button", { name: "清除筛选" })).toBeTruthy();
  });

  it("closes a compact filter sheet across a resize without taking unrelated focus", () => {
    const { resize } = renderAtClass(390, page());
    const trigger = () => screen.getByRole("button", { name: /^筛选/ });
    trigger().focus();
    fireEvent.click(trigger());
    screen.getByRole("combobox", { name: "时间" }).focus();
    resize(600);
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "时间" }));
    resize(599);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger());

    const table = screen.getByTestId("table");
    table.tabIndex = -1;
    table.focus();
    resize(600);
    expect(document.activeElement).toBe(table);
    resize(390);
    expect(document.activeElement).toBe(table);
  });

  it("skips hidden, disabled and editable controls after a touch resize", () => {
    const { resize } = renderAtClass(
      390,
      page(
        false,
        <>
          <button type="button" hidden>
            Hidden
          </button>
          <button type="button" disabled>
            Disabled
          </button>
          <input aria-label="Query" tabIndex={0} />
        </>,
      ),
    );
    const trigger = screen.getByRole("button", { name: /^筛选/ });
    fireEvent.pointerDown(trigger, { pointerType: "touch" });
    fireEvent.click(trigger);
    resize(600);
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "时间" }));
  });

  it("the filters stay while the page loads", () => {
    const { container } = renderAtClass(768, page(true));
    expect(container.querySelector(".cb-list-filters")).not.toBeNull();
  });
});
