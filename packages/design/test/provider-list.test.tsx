import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DesignProvider,
  FormSection,
  LoadingProviderList,
  ProviderList,
  type ProviderRow,
} from "../src/index";
import { css, parseCss } from "./css-rules";
import { renderAtClass } from "./width";

// The provider list (spec §6.33a, provider list design 2026-12-10): the flush item list's plain
// row in a fixed slot order, the state word only when the switch cannot say it, the switch column,
// and on compact the folded actions.

const real = window.matchMedia;
afterEach(() => {
  cleanup();
  window.matchMedia = real;
});

const zh = (ui: React.ReactElement) => render(<DesignProvider locale="zh">{ui}</DesignProvider>);

const openai = (over: Partial<ProviderRow> = {}): ProviderRow => ({
  id: "openai",
  mark: { text: "OpenAI" },
  title: "OpenAI",
  href: "/admin/plugins/extensions/openai",
  meta: ["12 个模型", { text: "扩展已停止", tone: "warn" }],
  state: { label: "不可用", tone: "warn" },
  actions: [
    { label: "模型与价格", href: "/admin/capabilities/models/openai" },
    { label: "配置", ariaLabel: "配置 OpenAI", onSelect: () => {} },
  ],
  toggle: { checked: true, label: "启用 OpenAI", onChange: () => {} },
  ...over,
});

const store: ProviderRow = {
  id: "s3",
  mark: { text: "S3" },
  title: "S3 对象存储",
  state: { label: "可用" },
  actions: [{ label: "打开配置", href: "/admin/plugins/extensions/s3" }],
};

/** The row's slots, through the box-less ClassForms wrapper of its actions. */
const slots = (li: HTMLElement): string[] =>
  [...li.children].flatMap((c) =>
    c.classList.contains("cb-class-form")
      ? slots(c as HTMLElement)
      : [c.getAttribute("data-part") ?? c.className],
  );

describe("ProviderList", () => {
  it("draws every row in the same slot order: mark, name and meta, state, actions, switch", () => {
    zh(<ProviderList label="提供方" rows={[openai()]} />);
    const list = screen.getByRole("list", { name: "提供方" });
    expect(list.getAttribute("data-inset")).toBe("flush");
    const row = within(list).getByRole("listitem");
    expect(slots(row)).toEqual([
      "object-mark",
      "cb-item-list-text",
      "provider-state",
      "cb-item-list-actions",
      "provider-switch",
    ]);
    expect(within(row).getByRole("link", { name: "OpenAI" }).getAttribute("href")).toBe(
      "/admin/plugins/extensions/openai",
    );
    const meta = row.querySelector('[data-part="provider-meta"]') as HTMLElement;
    expect(meta.textContent).toBe("12 个模型 · 扩展已停止");
    expect(within(meta).getByText("扩展已停止").getAttribute("data-tone")).toBe("warn");
    const state = row.querySelector('[data-part="provider-state"]') as HTMLElement;
    expect(state.textContent).toBe("不可用");
    expect(state.getAttribute("data-tone")).toBe("warn");
  });

  it("keyboard order: the name's link, the actions, then the switch, named by the provider", () => {
    zh(<ProviderList label="提供方" rows={[openai()]} />);
    const row = screen.getByRole("listitem");
    const focusable = [...row.querySelectorAll<HTMLElement>("a, button")].map(
      (e) => e.getAttribute("aria-label") ?? e.textContent,
    );
    expect(focusable).toEqual(["OpenAI", "模型与价格", "配置 OpenAI", "启用 OpenAI"]);
    expect(screen.getByRole("switch", { name: "启用 OpenAI" }).getAttribute("aria-checked")).toBe(
      "true",
    );
  });

  it("an on and serving switch row says no state; a row without a switch always does", () => {
    zh(
      <ProviderList
        label="提供方"
        rows={[openai({ id: "a", title: "Anthropic", meta: ["8 个模型"] }), store]}
      />,
    );
    // the page leaves `state` out for a serving row: nothing is drawn in its place
    const [serving, s3] = screen.getAllByRole("listitem") as [HTMLElement, HTMLElement];
    expect(serving.querySelector('[data-part="provider-state"]')?.textContent).toBe("不可用");
    const rows = [openai({ id: "a", title: "Anthropic", meta: ["8 个模型"] })];
    const { state: _s, ...on } = rows[0] as ProviderRow;
    cleanup();
    zh(<ProviderList label="提供方" rows={[on, store]} />);
    const [onRow, storeRow] = screen.getAllByRole("listitem") as [HTMLElement, HTMLElement];
    expect(onRow.querySelector('[data-part="provider-state"]')).toBeNull();
    expect(storeRow.querySelector('[data-part="provider-state"]')?.textContent).toBe("可用");
    expect(s3).toBeTruthy();
  });

  it("keeps the switch column empty on a row without a switch when another row has one", () => {
    zh(<ProviderList label="提供方" rows={[openai(), store]} />);
    const [, s3] = screen.getAllByRole("listitem") as [HTMLElement, HTMLElement];
    const column = s3.querySelector('[data-part="provider-switch"]') as HTMLElement;
    expect(column).toBeTruthy();
    expect(column.childElementCount).toBe(0);
    expect(column.getAttribute("aria-hidden")).toBe("true");
    cleanup();
    zh(<ProviderList label="存储后端" rows={[store]} />);
    expect(screen.getByRole("listitem").querySelector('[data-part="provider-switch"]')).toBeNull();
  });

  it("draws at most two actions, a navigation as a link and an action as a button", () => {
    const onSelect = vi.fn();
    zh(
      <ProviderList
        label="提供方"
        rows={[
          openai({
            actions: [
              { label: "模型与价格", href: "/m" },
              { label: "配置", ariaLabel: "配置 OpenAI", onSelect },
              { label: "第三个", onSelect },
            ],
          }),
        ]}
      />,
    );
    expect(screen.getByRole("link", { name: "模型与价格" }).getAttribute("href")).toBe("/m");
    fireEvent.click(screen.getByRole("button", { name: "配置 OpenAI" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "第三个" })).toBeNull();
  });

  it("the switch calls back with the next state", () => {
    const onChange = vi.fn();
    zh(
      <ProviderList
        label="提供方"
        rows={[openai({ toggle: { checked: false, label: "启用 OpenAI", onChange } })]}
      />,
    );
    fireEvent.click(screen.getByRole("switch", { name: "启用 OpenAI" }));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("empty: the panel empty state with the next step", () => {
    zh(
      <ProviderList
        label="提供方"
        rows={[]}
        empty={{ text: "还没有提供方。", action: <a href="/admin/plugins/extensions">去扩展</a> }}
      />,
    );
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByText("还没有提供方。")).toBeTruthy();
    expect(screen.getByRole("link", { name: "去扩展" })).toBeTruthy();
  });

  it("compact: the state word leads the meta line and the actions fold into the row's ⋯", () => {
    renderAtClass(390, <ProviderList label="提供方" rows={[openai(), store]} />);
    const [row, s3] = screen.getAllByRole("listitem") as [HTMLElement, HTMLElement];
    expect(row.querySelector('[data-part="provider-state"]')).toBeNull();
    expect(row.querySelector('[data-part="provider-meta"]')?.textContent).toBe(
      "不可用 · 12 个模型 · 扩展已停止",
    );
    expect(within(row).queryByRole("button", { name: "配置 OpenAI" })).toBeNull();
    // a lone action without a switch stays a dense button
    expect(within(s3).getByRole("link", { name: "打开配置" })).toBeTruthy();
    expect(within(s3).queryByRole("button", { name: /行操作/ })).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "行操作：OpenAI" }));
    const sheet = document.querySelector('[data-part="action-sheet"]') as HTMLElement;
    expect(sheet).toBeTruthy();
    expect(within(sheet).getByText("模型与价格")).toBeTruthy();
    expect(within(sheet).getByText("配置")).toBeTruthy();
  });

  it("loading: the loaded list's own rows, a mark tile, two bars and a switch slot", () => {
    zh(
      <FormSection id="providers" title="提供方" loading={{ providers: 2 }}>
        <span>never</span>
      </FormSection>,
    );
    expect(screen.queryByText("never")).toBeNull();
    const list = document.querySelector('[data-part="provider-list"]') as HTMLElement;
    expect(list.getAttribute("data-loading")).toBe("true");
    const rows = list.querySelectorAll('[data-part="provider-row"]');
    expect(rows).toHaveLength(2);
    const first = rows[0] as HTMLElement;
    expect(first.querySelector('[data-part="provider-mark-slot"]')).toBeTruthy();
    expect(first.querySelectorAll('[data-part="skeleton-text"]')).toHaveLength(2);
    expect(first.querySelector('[data-part="provider-switch"]')).toBeTruthy();
    expect(document.querySelector('[data-part="form-card"]')?.getAttribute("data-flush")).toBe(
      "true",
    );
    cleanup();
    zh(<LoadingProviderList rows={3} />);
    expect(document.querySelectorAll('[data-part="provider-row"]')).toHaveLength(3);
  });

  it("styles: the switch column is the switch's width, the compact meta wraps to two lines", () => {
    const rules = parseCss(css("templates.css"));
    const column = rules.find((r) => r.selector === ".cb-provider-switch");
    expect(column?.decls.width).toBe("var(--cb-space-7)");
    const compactMeta = rules.find(
      (r) => r.selector === ".cb-provider-meta" && r.at === "not all and (min-width: 600px)",
    );
    expect(compactMeta?.decls["-webkit-line-clamp"]).toBe("2");
  });
});
