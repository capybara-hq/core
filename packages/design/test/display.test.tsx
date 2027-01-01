import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import * as React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Badge,
  BarChart,
  type Brand,
  CAPYBARA_BITMAP,
  DesignProvider,
  Dither,
  EmptyState,
  Icon,
  Kbd,
  KeyValue,
  Logo,
  Metric,
  Pagination,
  Segmented,
  Skeleton,
  Sparkline,
  StatusMark,
  Tabs,
  Tooltip,
} from "../src/index";
import { pickOption } from "./support/select";

afterEach(cleanup);

const wrap = (ui: React.ReactElement, locale: "zh" | "en" = "zh") =>
  render(<DesignProvider locale={locale}>{ui}</DesignProvider>);

describe("StatusMark", () => {
  it("failed zh / en", () => {
    wrap(<StatusMark status="failed" />);
    expect(screen.getByText("失败")).toBeTruthy();
    cleanup();
    wrap(<StatusMark status="failed" />, "en");
    expect(screen.getByText("Failed")).toBeTruthy();
  });
  it("seven statuses: each has its own icon (spec §2.4), no character glyph", () => {
    const map = {
      running: "spinner",
      success: "check",
      failed: "circle-x",
      waiting: "pause",
      queued: "circle",
      cancelled: "ban",
      capped: "diamond",
    } as const;
    for (const [s, name] of Object.entries(map)) {
      const { container } = wrap(<StatusMark status={s as keyof typeof map} />);
      const mark = container.querySelector(`[data-status="${s}"]`) as HTMLElement;
      const expected = render(<Icon name={name} size={12} />).container.innerHTML;
      expect(mark.querySelector("svg")?.outerHTML).toBe(expected);
      expect(mark.textContent).not.toMatch(/[●✓✗‖○⊘◆]/);
      cleanup();
    }
  });
  it("已达上限（capped）有自己的符号与文字", () => {
    wrap(<StatusMark status="capped" />);
    expect(screen.getByText("已达上限")).toBeTruthy();
    cleanup();
    wrap(<StatusMark status="capped" />, "en");
    expect(screen.getByText("Cap reached")).toBeTruthy();
  });
  it("自定义 label", () => {
    wrap(<StatusMark status="success" label="完成" />);
    expect(screen.getByText("完成")).toBeTruthy();
  });
});

describe("Pagination", () => {
  it("left: total and page (signed reference); right: icon-only previous / next", async () => {
    const onPage = vi.fn();
    const { container } = wrap(<Pagination page={1} pageSize={50} total={1284} onPage={onPage} />);
    expect(screen.getByText("共 1,284 个 · 第 1 / 26 页")).toBeTruthy();
    const prev = screen.getByRole("button", { name: "上一页" }) as HTMLButtonElement;
    const next = screen.getByRole("button", { name: "下一页" }) as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
    // icon-only: the names are labels, no visible text; no page-number buttons
    expect(prev.textContent).toBe("");
    expect(next.querySelector('[data-icon="chevron-right"]')).not.toBeNull();
    expect(prev.getAttribute("data-part")).toBe("icon-button");
    expect(prev.getAttribute("data-density")).toBe("dense");
    expect(prev.getAttribute("data-variant")).toBe("default");
    expect(container.querySelectorAll("button")).toHaveLength(2);
    // the buttons come after the text (right-aligned by CSS)
    const info = container.querySelector('[data-part="pagination-info"]') as HTMLElement;
    expect(info.compareDocumentPosition(prev) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.click(next);
    expect(onPage).toHaveBeenCalledWith(2);
  });
  it("last page disables next; the page is clamped", () => {
    wrap(<Pagination page={30} pageSize={50} total={1284} onPage={() => {}} />);
    expect(screen.getByText("共 1,284 个 · 第 26 / 26 页")).toBeTruthy();
    expect((screen.getByRole("button", { name: "下一页" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
  it("per-page select when page sizes are given; English copy", async () => {
    const onPageSize = vi.fn();
    wrap(
      <Pagination
        page={2}
        pageSize={50}
        total={1284}
        pageSizes={[25, 50]}
        onPage={() => {}}
        onPageSize={onPageSize}
      />,
      "en",
    );
    expect(screen.getByText("1,284 total · page 2 / 26")).toBeTruthy();
    await pickOption(screen.getByRole("combobox"), "25");
    expect(onPageSize).toHaveBeenCalledWith(25);
  });
  it("total=0: page 1 / 1, both buttons disabled", () => {
    wrap(<Pagination page={1} pageSize={50} total={0} onPage={() => {}} />);
    expect(screen.getByText("共 0 个 · 第 1 / 1 页")).toBeTruthy();
    for (const name of ["上一页", "下一页"]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
  });
});

describe("Tabs", () => {
  it.each([false, true])(
    "reveals the selected tab after narrowing and preserves manual scroll (links: %s)",
    async (links) => {
      let resize = () => {};
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(readonly notify: () => void) {}
          observe(el: Element) {
            if (el.matches(".cb-tabs")) resize = this.notify;
          }
          disconnect() {}
          unobserve() {}
        },
      );
      try {
        const items = ["first", "last"].map((id) => ({
          id,
          label: id,
          ...(links ? { href: `/${id}` } : {}),
        }));
        const view = (value: string) => (
          <DesignProvider locale="en">
            <Tabs label="Views" items={items} value={value} />
          </DesignProvider>
        );
        const { container, rerender } = render(view("last"));
        const row = container.querySelector<HTMLElement>(".cb-tabs");
        if (!row) throw new Error("Missing tab row");
        const first = row.children[0] as HTMLElement;
        const last = row.children[1] as HTMLElement;
        Object.defineProperties(row, {
          clientWidth: { value: 200 },
          scrollWidth: { value: 500, configurable: true },
        });
        vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 40));
        vi.spyOn(last, "getBoundingClientRect").mockReturnValue(new DOMRect(350, 0, 100, 40));
        vi.spyOn(first, "getBoundingClientRect").mockReturnValue(new DOMRect(-90, 0, 100, 40));
        act(() => resize());
        expect(row.scrollLeft).toBe(300);
        row.scrollLeft = 150;
        fireEvent.scroll(row);
        act(() => resize());
        expect(row.scrollLeft).toBe(150);
        rerender(view("first"));
        expect(row.scrollLeft).toBe(10);
        expect(row.contains(document.activeElement)).toBe(false);
        if (links) {
          first.focus();
          await userEvent.setup().tab();
          expect(document.activeElement).toBe(last);
          expect(last.matches(".cb-tab:focus-visible")).toBe(true);
          Object.defineProperty(row, "scrollWidth", { value: 540 });
          act(() => resize());
          expect(row.scrollLeft).toBe(310);
          expect(document.activeElement).toBe(last);
          expect(first.getAttribute("aria-current")).toBe("page");
        }
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("带 href：当前项 aria-current=page，无 tablist", () => {
    wrap(
      <Tabs
        label="导航"
        value="b"
        items={[
          { id: "a", label: "A", href: "/a" },
          { id: "b", label: "B", href: "/b", count: 3 },
        ]}
      />,
    );
    expect(screen.getByRole("link", { name: /B/ }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: /A/ }).getAttribute("aria-current")).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
  });
  it("link tabs replace the history entry: a switch adds no back step", () => {
    const replaced: Record<string, boolean | undefined> = {};
    render(
      <DesignProvider
        locale="zh"
        link={({ href, children, replace, ...rest }) => {
          replaced[href] = replace;
          return (
            <a href={href} {...rest}>
              {children}
            </a>
          );
        }}
      >
        <Tabs
          label="导航"
          value="a"
          items={[
            { id: "a", label: "A", href: "/a" },
            { id: "b", label: "B", href: "/b" },
          ]}
        />
      </DesignProvider>,
    );
    expect(replaced).toEqual({ "/a": true, "/b": true });
  });
  it("无 href：tablist、aria-selected、onChange、禁用", async () => {
    const onChange = vi.fn();
    wrap(
      <Tabs
        label="分区"
        value="a"
        onChange={onChange}
        items={[
          { id: "a", label: "A" },
          { id: "b", label: "B" },
          { id: "c", label: "C", disabled: true },
        ]}
      />,
    );
    expect(screen.getByRole("tablist").getAttribute("aria-label")).toBe("分区");
    expect(screen.getByRole("tab", { name: "A" }).getAttribute("aria-selected")).toBe("true");
    await userEvent.click(screen.getByRole("tab", { name: "B" }));
    expect(onChange).toHaveBeenCalledWith("b");
    expect((screen.getByRole("tab", { name: "C" }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("方向键移动", async () => {
    const onChange = vi.fn();
    wrap(
      <Tabs
        label="x"
        value="a"
        onChange={onChange}
        items={[
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ]}
      />,
    );
    screen.getByRole("tab", { name: "A" }).focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(onChange).toHaveBeenCalledWith("b");
  });
});

describe("Tabs: no focus ring after a pointer (issue Y)", () => {
  const items = [
    { id: "a", label: "A" },
    { id: "b", label: "B" },
  ];
  function Stateful() {
    const [value, setValue] = React.useState("a");
    return <Tabs label="x" value={value} onChange={setValue} items={items} />;
  }
  it("a tab focused by a click is marked, so its :focus-visible ring is not drawn", async () => {
    wrap(<Stateful />);
    const b = screen.getByRole("tab", { name: "B" });
    await userEvent.click(b);
    expect(document.activeElement).toBe(b);
    expect(b.getAttribute("data-pointer-focus")).toBe("true");
    expect(screen.getByRole("tab", { name: "A" }).getAttribute("data-pointer-focus")).toBeNull();
  });
  it("a key press drops the mark: keyboard focus draws the ring again", async () => {
    wrap(<Stateful />);
    await userEvent.click(screen.getByRole("tab", { name: "B" }));
    await userEvent.keyboard("{ArrowLeft}");
    const a = screen.getByRole("tab", { name: "A" });
    expect(document.activeElement).toBe(a);
    expect(a.getAttribute("data-pointer-focus")).toBeNull();
    expect(screen.getByRole("tab", { name: "B" }).getAttribute("data-pointer-focus")).toBeNull();
  });
  it("leaving the tab drops the mark, so tabbing back draws the ring", async () => {
    wrap(
      <>
        <Stateful />
        <button type="button">after</button>
      </>,
    );
    const b = screen.getByRole("tab", { name: "B" });
    await userEvent.click(b);
    // a focus move with no key press (a click elsewhere, a script): only the blur drops it
    const after = screen.getByRole("button", { name: "after" });
    act(() => after.focus());
    expect(document.activeElement).toBe(after);
    expect(b.getAttribute("data-pointer-focus")).toBeNull();
  });
  it("a click on a tab that already has keyboard focus marks it (the focus does not move)", async () => {
    wrap(<Stateful />);
    const a = screen.getByRole("tab", { name: "A" });
    act(() => a.focus());
    expect(a.getAttribute("data-pointer-focus")).toBeNull();
    await userEvent.click(a);
    expect(document.activeElement).toBe(a);
    expect(a.getAttribute("data-pointer-focus")).toBe("true");
  });
  it("a modifier key alone keeps the mark (the browser does not count it as keyboard use)", async () => {
    wrap(<Stateful />);
    const b = screen.getByRole("tab", { name: "B" });
    await userEvent.click(b);
    await userEvent.keyboard("{Meta}{Shift}");
    expect(b.getAttribute("data-pointer-focus")).toBe("true");
    await userEvent.keyboard("{Enter}");
    expect(b.getAttribute("data-pointer-focus")).toBeNull();
  });
  it("a pointer press that gives no focus (WebKit, Firefox on macOS) leaves no mark for a later focus", async () => {
    wrap(<Stateful />);
    const b = screen.getByRole("tab", { name: "B" });
    // pointerdown and pointerup without the button taking focus, as a click there does
    fireEvent.pointerDown(b);
    fireEvent.pointerUp(b);
    expect(b.getAttribute("data-pointer-focus")).toBeNull();
    await act(() => new Promise((r) => setTimeout(r, 0)));
    // later, keyboard focus arrives (Tab): the ring must show, so no mark
    act(() => b.focus());
    expect(document.activeElement).toBe(b);
    expect(b.getAttribute("data-pointer-focus")).toBeNull();
  });
  it("a pointer press that is never released gives no mark to a focus on the next tick", async () => {
    wrap(<Stateful />);
    const b = screen.getByRole("tab", { name: "B" });
    fireEvent.pointerDown(b);
    await act(() => new Promise((r) => setTimeout(r, 0)));
    act(() => b.focus());
    expect(b.getAttribute("data-pointer-focus")).toBeNull();
  });
});

describe("Segmented", () => {
  it("moves from the focused radio after a controlled selection is rejected", async () => {
    const onChange = vi.fn();
    wrap(
      <Segmented
        label="Effort"
        value="low"
        onChange={onChange}
        options={["low", "medium", "high"].map((value) => ({ value, label: value }))}
      />,
    );
    const low = screen.getByRole("radio", { name: "low" });
    low.focus();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    expect(onChange.mock.calls).toEqual([["medium"], ["high"]]);
    expect(low.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "high" }));
  });

  // Spec §6.4: a Segmented hugs its segments or is `fill`; a stretching parent never widens the frame
  it("hugs its segments unless fill (max-width: max-content; fill lifts it)", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/display.css"), "utf8");
    const rule = (selector: string) => {
      const at = css.indexOf(`${selector} {`);
      expect(at, selector).toBeGreaterThanOrEqual(0);
      return css.slice(at, css.indexOf("}", at));
    };
    expect(rule(".cb-segmented")).toMatch(/max-width:\s*max-content/);
    expect(rule('.cb-segmented[data-fill="true"]')).toMatch(/max-width:\s*none/);
    expect(rule('.cb-segmented[data-fill="true"]')).toMatch(/width:\s*100%/);
    wrap(
      <Segmented
        label="v"
        value="a"
        onChange={() => {}}
        options={[
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ]}
      />,
    );
    expect(screen.getByRole("radiogroup").getAttribute("data-fill")).toBeNull();
  });

  it("radiogroup、选中、onChange", async () => {
    const onChange = vi.fn();
    wrap(
      <Segmented
        label="视图"
        value="a"
        onChange={onChange}
        options={[
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ]}
      />,
    );
    expect(screen.getByRole("radiogroup").getAttribute("aria-label")).toBe("视图");
    expect(screen.getByRole("radio", { name: "A" }).getAttribute("aria-checked")).toBe("true");
    await userEvent.click(screen.getByRole("radio", { name: "B" }));
    expect(onChange).toHaveBeenCalledWith("b");
  });
  it("接受 id / aria-describedby / aria-invalid（Field 转发）", () => {
    wrap(
      <Segmented
        id="seg"
        aria-describedby="seg-help"
        aria-invalid
        label="视图"
        value="a"
        onChange={() => {}}
        options={[{ value: "a", label: "A" }]}
      />,
    );
    const g = screen.getByRole("radiogroup", { name: "视图" });
    expect(g.id).toBe("seg");
    expect(g.getAttribute("aria-describedby")).toBe("seg-help");
    expect(g.getAttribute("aria-invalid")).toBe("true");
  });
});

describe("Badge / Kbd / Metric", () => {
  it("Badge tone", () => {
    const { container } = wrap(<Badge tone="accent">新</Badge>);
    expect(container.querySelector('[data-tone="accent"]')?.textContent).toBe("新");
  });
  it("Kbd", () => {
    const { container } = wrap(<Kbd>⌘K</Kbd>);
    expect(container.querySelector("kbd")?.textContent).toBe("⌘K");
  });
  it("Metric delta: trend icon + value", () => {
    const { container } = wrap(
      <Metric label="成功率" value="98%" delta={{ value: "8.2%", direction: "up" }} />,
    );
    expect(screen.getByText("成功率")).toBeTruthy();
    const up = screen.getByText("8.2%");
    expect(up.getAttribute("data-direction")).toBe("up");
    expect(up.querySelector("svg")).toBeTruthy();
    cleanup();
    wrap(<Metric label="延迟" value="1s" delta={{ value: "1.1s", direction: "down" }} />);
    expect(screen.getByText("1.1s").getAttribute("data-direction")).toBe("down");
    expect(container).toBeTruthy();
  });
});

describe("Tooltip", () => {
  it("聚焦后显示内容", async () => {
    wrap(
      <Tooltip content="提示文字">
        <button type="button">触发</button>
      </Tooltip>,
    );
    await userEvent.tab();
    expect((await screen.findAllByText("提示文字")).length).toBeGreaterThan(0);
  });
});

describe("Logo", () => {
  it("path 方块数等于位图 X 数（spec 位图实为 84，brief 中的 106 有误）", () => {
    const { container } = wrap(<Logo />);
    const x = CAPYBARA_BITMAP.join("").split("X").length - 1;
    expect(x).toBe(84);
    const d = container.querySelector("path")?.getAttribute("d") ?? "";
    expect((d.match(/M/g) ?? []).length).toBe(84);
    expect(container.querySelector("svg")?.getAttribute("shape-rendering")).toBe("crispEdges");
    expect(container.querySelector("svg")?.getAttribute("width")).toBe(String(14 * 3));
  });
  it("wordmark", () => {
    wrap(<Logo wordmark />);
    expect(screen.getByText("CAPYBARA")).toBeTruthy();
  });
});

describe("Dither", () => {
  it("is deterministic, 4px squares, greyscale only (no accent squares)", () => {
    const a = render(<Dither side="left" seed={7} />).container.innerHTML;
    cleanup();
    const b = render(<Dither side="left" seed={7} />).container.innerHTML;
    expect(a).toBe(b);
    cleanup();
    const { container } = render(<Dither side="right" seed={7} />);
    expect(container.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    const d = container.querySelector("path")?.getAttribute("d") ?? "";
    expect(d).toMatch(/^M\d+ \d+h4v4h-4z/);
    expect(container.querySelector("[data-accent]")).toBeNull();
  });
});

describe("Skeleton / BarChart", () => {
  it("Skeleton 行数", () => {
    const { container } = wrap(<Skeleton rows={3} />);
    expect(container.querySelectorAll('[data-part="skeleton-text"]').length).toBe(3);
  });
  it("BarChart role=img + aria-label", () => {
    wrap(
      <BarChart
        label="近 12 小时运行"
        current={1}
        series={[{ value: 3 }, { value: 5, fail: 2 }]}
      />,
    );
    expect(screen.getByRole("img").getAttribute("aria-label")).toBe("近 12 小时运行");
  });
  it("BarChart 撑满容器宽度：width=100%、preserveAspectRatio=none、默认高 120", () => {
    wrap(<BarChart label="趋势" series={[{ value: 3 }, { value: 5 }]} />);
    const svg = screen.getByRole("img");
    expect(svg.getAttribute("width")).toBe("100%");
    expect(svg.getAttribute("height")).toBe("120");
    expect(svg.getAttribute("preserveAspectRatio")).toBe("none");
  });
  it("BarChart height 可配", () => {
    wrap(<BarChart label="趋势" height={80} series={[{ value: 3 }]} />);
    expect(screen.getByRole("img").getAttribute("height")).toBe("80");
  });
});

describe("Sparkline", () => {
  it("12 根 4px 宽方柱，高 14，role=img", () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    wrap(<Sparkline label="24 小时运行" values={values} />);
    const svg = screen.getByRole("img", { name: "24 小时运行" });
    expect(svg.getAttribute("height")).toBe("14");
    const rects = svg.querySelectorAll("rect");
    expect(rects.length).toBe(12);
    for (const r of rects) expect(r.getAttribute("width")).toBe("4");
    const hs = [...rects].map((r) => Number(r.getAttribute("height")));
    expect(Math.max(...hs)).toBeLessThanOrEqual(14);
    expect(hs[11]).toBeGreaterThan(hs[0] ?? 0);
  });
  it("超过 12 个值只取最后 12 个", () => {
    wrap(<Sparkline label="s" values={Array.from({ length: 20 }, (_, i) => i)} />);
    expect(screen.getByRole("img").querySelectorAll("rect").length).toBe(12);
  });
});

describe("KeyValue", () => {
  it("键 8ch muted、值单行省略并带 title", () => {
    const { container } = wrap(
      <KeyValue
        rows={[
          { k: "ID", v: "agt_41acf09e" },
          { k: "模型", v: "claude-opus-5-5" },
        ]}
      />,
    );
    const dl = container.querySelector("dl.cb-kv");
    expect(dl).toBeTruthy();
    const dts = container.querySelectorAll("dt");
    expect(dts.length).toBe(2);
    expect((dts[0] as HTMLElement).style.width).toBe("8ch");
    const dd = screen.getByText("claude-opus-5-5");
    expect(dd.tagName).toBe("DD");
    expect(dd.getAttribute("title")).toBe("claude-opus-5-5");
  });
  it("supports a custom key width and truncates by default", () => {
    const { container } = wrap(<KeyValue keyWidth="12ch" rows={[{ k: "a", v: "b" }]} />);
    expect((container.querySelector("dt") as HTMLElement).style.width).toBe("12ch");
    expect(container.querySelector("dl")?.hasAttribute("data-wrap")).toBe(false);
  });

  it("wraps a single column of device facts only when requested", () => {
    const rows = [{ k: "Network", v: "example.org" }];
    const { container } = wrap(<KeyValue wrap rows={rows} />);
    expect(container.querySelector("dl")?.dataset.wrap).toBe("true");
  });

  it("keeps an explicit width on wrapped facts", () => {
    const { container } = wrap(
      <KeyValue variant="facts" keyWidth="12ch" wrap rows={[{ k: "Organization", v: "Acme" }]} />,
    );
    expect(container.querySelector("dt")?.style.width).toBe("12ch");
    expect(container.querySelector("dl")?.hasAttribute("data-fit-keys")).toBe(false);
  });

  it("keeps the two-column grid unchanged when wrap is requested", () => {
    const { container } = wrap(<KeyValue columns={2} wrap rows={[{ k: "Key", v: "Value" }]} />);
    const list = container.querySelector("dl");
    expect(list?.dataset.columns).toBe("2");
    expect(list?.hasAttribute("data-wrap")).toBe(false);
  });
});

describe("清理：Pagination 页码越界、Tabs 无匹配值", () => {
  it("a page past the last shows the last page (summary, next disabled)", () => {
    wrap(<Pagination page={99} pageSize={50} total={120} onPage={() => {}} />);
    expect(screen.getByText("共 120 个 · 第 3 / 3 页")).toBeTruthy();
    expect((screen.getByRole("button", { name: /下一页/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
  it("a page below 1 shows page 1", () => {
    const onPage = vi.fn();
    wrap(<Pagination page={0} pageSize={50} total={120} onPage={onPage} />);
    expect(screen.getByText("共 120 个 · 第 1 / 3 页")).toBeTruthy();
    expect((screen.getByRole("button", { name: /上一页/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
  it("value 不匹配任何可用页签：第一个可用页签 tabIndex=0，可 Tab 进入并用方向键移动", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    wrap(
      <Tabs
        label="分区"
        value="gone"
        onChange={onChange}
        items={[
          { id: "a", label: "A", disabled: true },
          { id: "b", label: "B" },
          { id: "c", label: "C" },
        ]}
      />,
    );
    const tabs = screen.getAllByRole("tab") as HTMLButtonElement[];
    expect(tabs.map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
    await user.tab();
    expect(document.activeElement).toBe(tabs[1]);
    await user.keyboard("{ArrowRight}");
    expect(onChange).toHaveBeenCalledWith("c");
  });
  it("value 指向禁用页签时同样回落到第一个可用页签", () => {
    wrap(
      <Tabs
        label="分区"
        value="a"
        items={[
          { id: "a", label: "A", disabled: true },
          { id: "b", label: "B" },
        ]}
      />,
    );
    expect((screen.getByRole("tab", { name: "B" }) as HTMLButtonElement).tabIndex).toBe(0);
  });
});

describe("EmptyState with a theme brand (theme brand coverage §3)", () => {
  const brand = (b: Partial<Brand>): Brand => ({
    markUrl: null,
    wordmark: null,
    illustrationUrl: null,
    decoration: "dither",
    productName: null,
    ...b,
  });
  const draw = (size: "page" | "panel" | "compact", b?: Brand) =>
    render(
      <DesignProvider locale="en" {...(b ? { brand: b } : {})}>
        <EmptyState text="Nothing yet" size={size} />
      </DesignProvider>,
    ).container;

  it.each(["page", "panel"] as const)(
    "%s draws the theme art as a masked box with --cb-brand-art",
    (size) => {
      const c = draw(size, brand({ markUrl: "/m.svg" }));
      const box = c.querySelector('[data-part="empty-illustration"]');
      const art = box?.querySelector<HTMLElement>('[data-part="empty-brand-art"]');
      expect(art).not.toBeNull();
      expect(art?.style.getPropertyValue("--cb-brand-art")).toBe('url("/m.svg")');
      expect(box?.querySelector("svg")).toBeNull();
      expect(box?.getAttribute("aria-hidden")).toBe("true");
    },
  );

  it("illustrationUrl wins over markUrl", () => {
    const c = draw("page", brand({ markUrl: "/m.svg", illustrationUrl: "/i.svg" }));
    const art = c.querySelector<HTMLElement>('[data-part="empty-brand-art"]');
    expect(art?.style.getPropertyValue("--cb-brand-art")).toBe('url("/i.svg")');
  });

  it("compact draws no art", () => {
    const c = draw("compact", brand({ markUrl: "/m.svg", illustrationUrl: "/i.svg" }));
    expect(c.querySelector('[data-part="empty-illustration"]')).toBeNull();
    expect(c.querySelector('[data-part="empty-brand-art"]')).toBeNull();
  });

  it("without a brand the DOM equals the markup before theme art existed", () => {
    expect(draw("page").innerHTML).toMatchInlineSnapshot(
      `"<div class="cb-empty-state" data-part="empty-state" data-size="page"><span class="cb-empty-state-art" data-part="empty-illustration" aria-hidden="true"><svg class="cb-logo-line" width="85" height="61" viewBox="0 0 85 61" shape-rendering="crispEdges" aria-hidden="true" focusable="false"><path d="M60.5 0.5H66.5M60.5 0.5V6.5M66.5 0.5V6.5M54.5 6.5H60.5M54.5 6.5V12.5M66.5 6.5H72.5M72.5 6.5V12.5M18.5 12.5H24.5M18.5 12.5V18.5M24.5 12.5H30.5M30.5 12.5H36.5M36.5 12.5H42.5M42.5 12.5H48.5M48.5 12.5H54.5M66.5 18.5H72.5M72.5 12.5H78.5M78.5 12.5H84.5M84.5 12.5V18.5M12.5 18.5H18.5M12.5 18.5V24.5M66.5 18.5V24.5M72.5 18.5V24.5M84.5 18.5V24.5M6.5 24.5H12.5M6.5 24.5V30.5M66.5 24.5H72.5M84.5 24.5V30.5M6.5 30.5V36.5M78.5 36.5H84.5M84.5 30.5V36.5M6.5 42.5H12.5M6.5 36.5V42.5M72.5 42.5H78.5M78.5 36.5V42.5M12.5 42.5V48.5M24.5 48.5H30.5M30.5 48.5H36.5M42.5 48.5H48.5M48.5 48.5H54.5M66.5 48.5H72.5M72.5 42.5V48.5M12.5 48.5V54.5M24.5 48.5V54.5M36.5 48.5V54.5M42.5 48.5V54.5M54.5 48.5V54.5M66.5 48.5V54.5M12.5 60.5H18.5M12.5 54.5V60.5M18.5 60.5H24.5M24.5 54.5V60.5M36.5 60.5H42.5M36.5 54.5V60.5M42.5 54.5V60.5M54.5 60.5H60.5M54.5 54.5V60.5M60.5 60.5H66.5M66.5 54.5V60.5"></path></svg></span><span class="cb-empty-state-words"><p class="cb-empty-state-text" data-part="empty-state-text">Nothing yet</p></span></div>"`,
    );
    cleanup();
    expect(draw("panel").innerHTML).toMatchInlineSnapshot(
      `"<div class="cb-empty-state" data-part="empty-state" data-size="panel"><span class="cb-empty-state-art" data-part="empty-illustration" aria-hidden="true"><svg class="cb-logo-line" width="57" height="41" viewBox="0 0 57 41" shape-rendering="crispEdges" aria-hidden="true" focusable="false"><path d="M40.5 0.5H44.5M40.5 0.5V4.5M44.5 0.5V4.5M36.5 4.5H40.5M36.5 4.5V8.5M44.5 4.5H48.5M48.5 4.5V8.5M12.5 8.5H16.5M12.5 8.5V12.5M16.5 8.5H20.5M20.5 8.5H24.5M24.5 8.5H28.5M28.5 8.5H32.5M32.5 8.5H36.5M44.5 12.5H48.5M48.5 8.5H52.5M52.5 8.5H56.5M56.5 8.5V12.5M8.5 12.5H12.5M8.5 12.5V16.5M44.5 12.5V16.5M48.5 12.5V16.5M56.5 12.5V16.5M4.5 16.5H8.5M4.5 16.5V20.5M44.5 16.5H48.5M56.5 16.5V20.5M4.5 20.5V24.5M52.5 24.5H56.5M56.5 20.5V24.5M4.5 28.5H8.5M4.5 24.5V28.5M48.5 28.5H52.5M52.5 24.5V28.5M8.5 28.5V32.5M16.5 32.5H20.5M20.5 32.5H24.5M28.5 32.5H32.5M32.5 32.5H36.5M44.5 32.5H48.5M48.5 28.5V32.5M8.5 32.5V36.5M16.5 32.5V36.5M24.5 32.5V36.5M28.5 32.5V36.5M36.5 32.5V36.5M44.5 32.5V36.5M8.5 40.5H12.5M8.5 36.5V40.5M12.5 40.5H16.5M16.5 36.5V40.5M24.5 40.5H28.5M24.5 36.5V40.5M28.5 36.5V40.5M36.5 40.5H40.5M36.5 36.5V40.5M40.5 40.5H44.5M44.5 36.5V40.5"></path></svg></span><span class="cb-empty-state-words"><p class="cb-empty-state-text" data-part="empty-state-text">Nothing yet</p></span></div>"`,
    );
  });

  it.each(["page", "panel"] as const)(
    "%s without a brand, or with both URLs null, equals today's DOM",
    (size) => {
      const today = draw(size).innerHTML;
      cleanup();
      expect(today).toContain("cb-logo-line");
      expect(draw(size, brand({ wordmark: "BRAND KIT" })).innerHTML).toBe(today);
      cleanup();
      expect(draw(size, brand({ markUrl: "", illustrationUrl: "" })).innerHTML).toBe(today);
    },
  );
});
