import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppShell,
  DesignProvider,
  FormPage,
  FormSection,
  Grid,
  InboxPage,
  LIST_DETAIL_FITS,
  ListDetail,
  ListDetailItem,
  ListDetailList,
  type ListDetailProps,
  ReferenceScreen,
  TracePage,
  WizardPage,
} from "../src/index";
import { css, parseCss } from "./css-rules";
import { renderAtClass } from "./width";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function region(p: Partial<ListDetailProps> = {}, locale: "zh" | "en" = "zh") {
  const props: ListDetailProps = {
    list: <p>THE LIST</p>,
    detail: null,
    onBack: () => {},
    listMin: 320,
    detailMin: 360,
    label: "收件箱",
    ...p,
  };
  const ui = (q: ListDetailProps) => (
    <DesignProvider locale={locale}>
      <ListDetail {...q} />
    </DesignProvider>
  );
  const r = render(ui(props));
  return { ...r, again: (q: Partial<ListDetailProps>) => r.rerender(ui({ ...props, ...q })) };
}

const part = (p: string) => document.querySelector(`[data-part="${p}"]`) as HTMLElement | null;

describe("ListDetail draws both forms, CSS picks one (first paint follows the window)", () => {
  it("renders the list, the detail pane, the back bar and the open flag in the server render", () => {
    const html = renderToString(
      <DesignProvider locale="zh">
        <ListDetail
          list={<p>THE LIST</p>}
          detail={<p>THE ITEM</p>}
          onBack={() => {}}
          listMin={320}
          detailMin={360}
          label="收件箱"
        />
      </DesignProvider>,
    );
    expect(html).toContain("THE LIST");
    expect(html).toContain("THE ITEM");
    expect(html).toContain('data-part="back-bar"');
    expect(html).toContain('data-open="true"');
    expect(html).toContain('data-fit="680"');
  });

  it("with nothing open the stack shows the list (open=false), two panes show the preview", () => {
    region({ preview: <p>DEFAULT ITEM</p> });
    expect(part("list-detail")?.getAttribute("data-open")).toBe("false");
    expect(screen.getByText("THE LIST")).toBeTruthy();
    expect(screen.getByText("DEFAULT ITEM")).toBeTruthy();
  });

  it("the back button is named by shell.back and calls onBack", async () => {
    const onBack = vi.fn();
    region({ detail: <p>THE ITEM</p>, onBack });
    await userEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("the back button reads Back in English", () => {
    region({ detail: <p>x</p> }, "en");
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
  });

  it("the stylesheet has the stack rules at each fit's threshold, one below the sum", () => {
    const sheet = css("templates.css");
    for (const fit of LIST_DETAIL_FITS) {
      expect(sheet).toContain(`@container cb-ld (max-width: ${fit - 1}px) {`);
      expect(sheet).toContain(
        `.cb-listdetail[data-fit="${fit}"][data-open="true"] > .cb-listdetail-list`,
      );
    }
    expect(sheet).toMatch(/\.cb-ld \{[^}]*container: cb-ld \/ inline-size;/);
  });

  it("refuses a fit the stylesheet has no rules for", () => {
    expect(() => region({ listMin: 300, detailMin: 300 })).toThrow(/no stylesheet rules/);
  });

  it("the list keeps its scroll position while an item covers it", () => {
    const r = region();
    const pane = part("list-pane") as HTMLElement;
    pane.scrollTop = 120;
    fireEvent.scroll(pane);
    r.again({ detail: <p>x</p> });
    // a browser drops the offset of a hidden element
    pane.scrollTop = 0;
    r.again({ detail: null });
    expect(pane.scrollTop).toBe(120);
  });

  it("the footer sits under both panes", () => {
    region({ footer: <p>DECISIONS</p> });
    expect(part("list-detail-footer")?.textContent).toBe("DECISIONS");
  });
});

describe("inside the shell the open item is a pushed page", () => {
  it("registers back with the shell, hides the own bar on compact by CSS", async () => {
    const onBack = vi.fn();
    render(
      <DesignProvider locale="zh">
        <AppShell sidebar={SIDEBAR} pathname="/inbox">
          <ListDetail
            list={<p>L</p>}
            detail={<p>D</p>}
            onBack={onBack}
            listMin={320}
            detailMin={360}
            label="x"
          />
        </AppShell>
      </DesignProvider>,
    );
    const top = document.querySelector('[data-part="floating-bar"]') as HTMLElement;
    expect(top.getAttribute("data-lead")).toBe("back");
    await userEvent.click(within(top).getByRole("button", { name: "返回" }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(
      parseCss(css("templates.css")).some(
        (r) =>
          r.at === "not all and (min-width: 600px)" &&
          r.selector
            .split(",")
            .map((x) => x.trim())
            .includes(
              ".cb-shell .cb-listdetail[data-fit] > .cb-listdetail-detail > .cb-listdetail-bar",
            ) &&
          r.decls.display === "none",
      ),
    ).toBe(true);
  });
});

describe("the compact forms of the templates", () => {
  it("ActionRow stacks the primary on its own line; the compact CSS makes it sticky above the keyboard", () => {
    render(
      <DesignProvider locale="zh">
        <FormPage
          header={{ path: [{ label: "a" }], title: "表单" }}
          actionRow={{
            cancel: { label: "放弃", onSelect: () => {} },
            primary: { label: "保存", onSelect: () => {} },
          }}
        >
          <FormSection id="s" title="s" description="d">
            x
          </FormSection>
        </FormPage>
      </DesignProvider>,
    );
    expect(part("action-secondary")?.textContent).toBe("放弃");
    expect(part("action-primary")?.textContent).toBe("保存");
    const rules = parseCss(css("templates.css")).filter(
      (r) => r.at === "not all and (min-width: 600px)",
    );
    const decl = (selector: string, prop: string) =>
      rules.find((r) => r.selector === selector)?.decls[prop];
    expect(decl(".cb-actionrow", "position")).toBe("sticky");
    expect(decl(".cb-actionrow", "bottom")).toBe("0");
    expect(decl(".cb-actionrow", "padding")).toContain("var(--cb-keyboard-inset, 0px)");
    expect(decl(".cb-actionrow .cb-actionrow-frame", "flex-direction")).toBe("column");
    expect(
      decl(
        ".cb-actionrow .cb-actionrow-others > *, .cb-actionrow .cb-actionrow-primary > *",
        "height",
      ),
    ).toBe("var(--cb-touch-hit)");
    expect(decl(".cb-actionrow .cb-actionrow-primary > *", "height")).toBe(
      "var(--cb-touch-primary)",
    );
    // the primary takes its own line on the same query (the zoom band included)
    expect(decl(".cb-actionrow .cb-actionrow-primary", "display")).toBe("flex");
  });

  it("WizardPage's compact step bar reads 2 / 4 and names the step", () => {
    render(
      <DesignProvider locale="zh">
        <WizardPage
          header={{ path: [{ label: "a" }], title: "向导" }}
          steps={["一", "二", "三", "四"]}
          current={1}
          actionRow={{ primary: { label: "下一步", onSelect: () => {} } }}
        >
          x
        </WizardPage>
      </DesignProvider>,
    );
    const count = part("step-count") as HTMLElement;
    expect(count.querySelector('[aria-hidden="true"]')?.textContent).toBe("2 / 4");
    // the step list is hidden on compact: the count names the step for assistive technology
    expect(count.querySelector(".cb-sr-only")?.textContent).toBe("第 2 步，共 4 步：二");
  });
});

const SIDEBAR = {
  context: {
    kind: "work" as const,
    org: { name: "Acme", initial: "A", slug: "acme", role: "所有者", menu: [] },
    primary: [{ id: "agents", label: "Agents", href: "/agents", icon: "agent" as const }],
    more: [],
  },
  newConversation: { href: "/" },
  activeNav: "agents",
  account: { name: "grant", menu: [] },
};

describe("InboxPage structure (spec §5.7: the list beside the open item, R24)", () => {
  it("draws the 320 rail and the open item: title, facts, content, the decision row in the pane", () => {
    render(
      <DesignProvider locale="zh">
        <InboxPage
          header={{ path: [{ label: "a" }], title: "收件箱" }}
          list={<p>L</p>}
          title="需要你批准"
          facts={[{ label: "工具", value: "Acme" }]}
          factsLabel="详情"
          aside={<p>LINK</p>}
          actionRow={{ primary: { label: "批准", onSelect: () => {} } }}
          open
        >
          <p>CONTENT</p>
        </InboxPage>
      </DesignProvider>,
    );
    expect(part("rail")?.textContent).toBe("L");
    expect(screen.getByRole("heading", { level: 2, name: "需要你批准" })).toBeTruthy();
    const facts = screen.getByRole("complementary", { name: "详情" });
    expect(facts.querySelector('[data-part="fact-key"]')?.textContent).toBe("工具");
    expect(facts.textContent).toContain("LINK");
    expect(part("list-detail-content")?.textContent).toBe("CONTENT");
    // the decision row closes the open item's pane (spec §6.47), not a footer under both panes
    const item = part("list-detail-item") as HTMLElement;
    expect(item.lastElementChild?.getAttribute("data-part")).toBe("action-row");
    expect(part("list-detail-footer")).toBeNull();
  });

  it("from a 1100 region the facts are a 400 column beside the content", () => {
    const wide = parseCss(css("templates.css")).filter((r) => r.at === "cb-ld (min-width: 1100px)");
    const body = wide.find((r) => r.selector === '.cb-ld-item-body[data-facts="true"]');
    expect(body?.decls["grid-template-columns"]).toBe("minmax(0, 1fr) 400px");
  });
});

describe('Grid columns="list-detail"', () => {
  it("is a ListDetail (fit 580) once it has an open state, else it stacks by its own frame", () => {
    const { container, rerender } = render(
      <DesignProvider locale="zh">
        <Grid columns="list-detail" divided open={false} onBack={() => {}} label="文件">
          <p>FILES</p>
          <p>EDITOR</p>
        </Grid>
      </DesignProvider>,
    );
    const region = container.querySelector('[data-columns="list-detail"]') as HTMLElement;
    expect(region.getAttribute("data-fit")).toBe("580");
    expect(region.getAttribute("data-open")).toBe("false");
    expect(region.getAttribute("data-divided")).toBe("true");
    rerender(
      <DesignProvider locale="zh">
        <Grid columns="list-detail" divided open onBack={() => {}} label="文件">
          <p>FILES</p>
          <p>EDITOR</p>
        </Grid>
      </DesignProvider>,
    );
    expect(region.getAttribute("data-open")).toBe("true");
    cleanup();
    const plain = render(
      <DesignProvider locale="zh">
        <Grid columns="list-detail">
          <p>A</p>
          <p>B</p>
        </Grid>
      </DesignProvider>,
    );
    expect(plain.container.querySelector(".cb-grid-frame > .cb-grid")).not.toBeNull();
    expect(css("controls.css")).toContain("@container cb-grid (max-width: 579px)");
  });
});

describe("TracePage on compact", () => {
  it("carries the open flag and a back button that calls onBack", async () => {
    const onBack = vi.fn();
    render(
      <DesignProvider locale="zh">
        <TracePage
          header={{ path: [{ label: "a" }], title: "轨迹" }}
          waterfall={<p>W</p>}
          detail={<p>D</p>}
          open
          onBack={onBack}
        />
      </DesignProvider>,
    );
    expect(document.querySelector(".cb-trace")?.getAttribute("data-open")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe("ListDetailList and ListDetailItem (spec §6.47: the list rows, the open item)", () => {
  const items = [
    {
      id: "a",
      title: "需要你批准",
      trailing: "v0.1.0",
      meta: "Acme 工单 · 研究助手",
      at: "14:02",
      waiting: true,
    },
    { id: "b", title: "运行完成", meta: "周报 · 周报助手", at: "昨天" },
  ];

  it("wraps unbroken inbox titles and body text inside the detail scroll area", () => {
    const body = parseCss(css("templates.css")).find((r) => r.selector === ".cb-ld-item-body");
    expect(body?.decls["overflow-wrap"]).toBe("anywhere");
  });

  it.each(["stack", "split", "outside", "removed"] as const)(
    "keeps focus with the activated row and its detail (%s)",
    (mode) => {
      const list = <ListDetailList label="Inbox" items={items} current="b" onOpen={() => {}} />;
      const r = region({ list });
      const pane = part("list-pane") as HTMLElement;
      const row = screen.getByRole("button", { name: /运行完成/ });
      row.focus();
      fireEvent.click(row);
      if (mode !== "split") pane.style.display = "none";
      r.again({ detail: <ListDetailItem title="Report">Content</ListDetailItem> });
      const heading = screen.getByRole("heading", { name: "Report" });
      expect(document.activeElement).toBe(mode === "split" ? row : heading);
      const outside = document.createElement("button");
      document.body.append(outside);
      try {
        if (mode === "outside") outside.focus();
        pane.style.display = "block";
        if (mode !== "split") part("detail-pane")?.style.setProperty("display", "none");
        r.again({ detail: null, list: mode === "removed" ? null : list });
        if (mode === "removed") expect(row.isConnected).toBe(false);
        else expect(document.activeElement).toBe(mode === "outside" ? outside : row);
      } finally {
        outside.remove();
      }
    },
  );

  it.each(["row", "page", "control", "skip"] as const)(
    "moves focus on collapse only when the list loses it (%s)",
    (origin) => {
      let resize = () => {};
      const disconnect = vi.fn();
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(private notify: () => void) {}
          observe(el: Element) {
            if (el.matches('[data-part="list-pane"]')) resize = this.notify;
          }
          disconnect = disconnect;
        },
      );
      try {
        const list = <ListDetailList label="Inbox" items={items} onOpen={() => {}} />;
        const view = (detail: React.ReactNode) => (
          <DesignProvider locale="en">
            <main tabIndex={-1}>
              <ListDetail
                list={list}
                detail={detail}
                onBack={() => {}}
                listMin={320}
                detailMin={360}
                label="Inbox"
              />
            </main>
          </DesignProvider>
        );
        const r = render(view(null));
        const pane = part("list-pane") as HTMLElement;
        const row = screen.getByRole("button", { name: /运行完成/ });
        row.focus();
        fireEvent.click(row);
        r.rerender(
          view(
            <ListDetailItem title="Report">
              <button type="button">Review</button>
            </ListDetailItem>,
          ),
        );
        const heading = screen.getByRole("heading", { name: "Report" });
        const review = screen.getByRole("button", { name: "Review" });
        const main = screen.getByRole("main");
        if (origin === "skip") main.focus();
        if (origin === "control") review.focus();
        if (origin === "page") row.blur();
        pane.style.display = "none";
        resize();
        const expected = origin === "control" ? review : heading;
        expect(document.activeElement).toBe(origin === "skip" ? main : expected);
        review.focus();
        resize();
        expect(document.activeElement).toBe(review);
        r.rerender(view(null));
        expect(disconnect).toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([true, false])(
    "tracks a new selection after widening and closing (stacked: %s)",
    (stacked) => {
      const list = <ListDetailList label="Inbox" items={items} onOpen={() => {}} />;
      const r = region({ list });
      const pane = part("list-pane") as HTMLElement;
      const detail = part("detail-pane") as HTMLElement;
      const [a, b] = within(pane).getAllByRole("button");
      if (!a || !b) throw new Error("Expected two rows");
      fireEvent.click(a);
      pane.style.display = "none";
      r.again({ detail: <ListDetailItem title="First" /> });
      pane.style.display = "block";
      pane.scrollTop = 620;
      fireEvent.scroll(pane);
      fireEvent.click(b);
      r.again({ detail: <ListDetailItem title="Second" /> });
      const heading = screen.getByRole("heading", { name: "Second" });
      heading.focus();
      if (stacked) {
        detail.style.display = "none";
        pane.scrollTop = 0;
      }
      r.again({ detail: null, preview: <ListDetailItem title="Second" /> });
      expect(document.activeElement).toBe(stacked ? b : heading);
      expect(pane.scrollTop).toBe(620);
    },
  );

  it("more pages: Load more under the grouped list from 600, its failure beside it", () => {
    const onLoadMore = vi.fn();
    renderAtClass(
      1280,
      <ListDetailList
        label="文件"
        groups={[
          { id: "today", label: "今天", items: [items[0] as (typeof items)[number]] },
          { id: "older", label: "更早", items: [items[1] as (typeof items)[number]] },
        ]}
        onOpen={() => {}}
        onLoadMore={onLoadMore}
        hasMore
        loadMoreError="读取失败"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /加载更多|Load more/ }));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
    expect(screen.getByText("读取失败")).toBeTruthy();
  });

  it("the last page draws no Load more", () => {
    renderAtClass(
      1280,
      <ListDetailList label="文件" items={items} onOpen={() => {}} onLoadMore={() => {}} />,
    );
    expect(screen.queryByRole("button", { name: /加载更多|Load more/ })).toBeNull();
  });

  it("draws one row per item: the state dot, title over meta, the time at the end", async () => {
    const onOpen = vi.fn();
    render(
      <DesignProvider locale="zh">
        <ListDetailList label="收件箱" items={items} current="a" onOpen={onOpen} />
      </DesignProvider>,
    );
    const list = screen.getByRole("list", { name: "收件箱" });
    const rows = [...list.querySelectorAll('[data-part="list-row"]')] as HTMLElement[];
    expect(rows).toHaveLength(2);
    const [first, second] = rows as [HTMLElement, HTMLElement];
    // the dot slot is always there (the text keeps one indent); only a waiting item fills it
    expect(first.querySelector('[data-part="list-dot"]')?.getAttribute("data-state")).toBe("warn");
    expect(within(first).getByRole("img", { name: "等待中" })).toBeTruthy();
    expect(second.querySelector('[data-part="list-dot"]')?.getAttribute("data-state")).toBeNull();
    expect(within(second).queryByRole("img")).toBeNull();
    expect(first.querySelector('[data-part="list-title"]')?.textContent).toBe("需要你批准");
    expect(first.querySelector('[data-part="list-title"]')?.getAttribute("title")).toBe(
      "需要你批准",
    );
    // a version beside the title is never cut: the title takes the ellipsis
    expect(first.querySelector('[data-part="list-trailing"]')?.textContent).toBe("v0.1.0");
    expect(second.querySelector('[data-part="list-trailing"]')).toBeNull();
    expect(first.querySelector('[data-part="list-meta"]')?.textContent).toBe(
      "Acme 工单 · 研究助手",
    );
    expect(first.lastElementChild?.getAttribute("data-part")).toBe("list-time");
    expect(first.getAttribute("aria-current")).toBe("true");
    expect(second.getAttribute("aria-current")).toBeNull();
    expect(fireEvent.keyDown(second, { key: "Enter", repeat: true })).toBe(false);
    await userEvent.click(second);
    expect(onOpen).toHaveBeenCalledWith("b");
  });

  it("the open item: its h2 title, the facts (mono keys, prose values, a mono key row), actions last", () => {
    render(
      <DesignProvider locale="zh">
        <ListDetailItem
          title="需要你批准"
          facts={[
            { label: "工具", value: "Acme 工单: 发送消息" },
            { label: "键", value: "mcp__acme__send", mono: true },
          ]}
          actions={<p>ACTIONS</p>}
        />
      </DesignProvider>,
    );
    expect(screen.getByRole("heading", { level: 2, name: "需要你批准" })).toBeTruthy();
    const keys = [...document.querySelectorAll('[data-part="fact-key"]')].map((k) => k.textContent);
    expect(keys).toEqual(["工具", "键"]);
    expect(part("key-value")?.getAttribute("data-variant")).toBe("facts");
    expect(part("key-value")?.getAttribute("data-wrap")).toBe("true");
    expect(part("key-value")?.getAttribute("data-fit-keys")).toBe("true");
    expect((part("fact-key") as HTMLElement).style.width).toBe("");
    const values = [...document.querySelectorAll(".cb-kv-value")];
    expect(values.map((v) => v.getAttribute("data-mono"))).toEqual([null, "true"]);
    const item = part("list-detail-item") as HTMLElement;
    expect(item.lastElementChild?.textContent).toBe("ACTIONS");
  });

  it("styles: 64 px rows split by line-soft, the selected row, the facts' faces", () => {
    const rules = parseCss(css("templates.css"));
    const at = (sel: string) => rules.find((r) => r.at === null && r.selector === sel)?.decls;
    expect(at(".cb-ld-row")?.height).toBe("64px");
    expect(at(".cb-ld-row")?.["border-top"]).toBe("1px solid var(--cb-line-soft)");
    expect(at('.cb-ld-row[aria-current="true"]')?.background).toBe("var(--cb-accent-tint)");
    expect(at(".cb-ld-time")?.color).toBe("var(--cb-faint)");
    expect(at(".cb-ld-item-body")?.padding).toBe("var(--cb-space-4)");
    const display = parseCss(css("display.css"));
    const d = (sel: string) => display.find((r) => r.at === null && r.selector === sel)?.decls;
    expect(d('.cb-kv[data-fit-keys="true"]')?.["grid-template-columns"]).toBe(
      "fit-content(45%) minmax(0, 1fr)",
    );
    expect(d('.cb-kv[data-variant="facts"] .cb-kv-value')?.["font-family"]).toBe(
      "var(--cb-font-prose)",
    );
    expect(d('.cb-kv[data-variant="facts"] .cb-kv-value[data-mono="true"]')?.["font-family"]).toBe(
      "var(--cb-font-code)",
    );
  });
});

describe("ReferenceScreen (the reference set's compact frame)", () => {
  it("draws the top, the body and the bottom in one column, and hides a ListDetail's own back bar", () => {
    render(
      <DesignProvider locale="zh">
        <ReferenceScreen top={<p>TOP</p>} bottom={<p>BOTTOM</p>}>
          <p>BODY</p>
        </ReferenceScreen>
      </DesignProvider>,
    );
    const screenEl = part("screen") as HTMLElement;
    expect([...screenEl.children].map((c) => c.textContent)).toEqual(["TOP", "BODY", "BOTTOM"]);
    const compact = parseCss(css("templates.css")).filter(
      (r) => r.at === "not all and (min-width: 600px)",
    );
    expect(
      compact.some(
        (r) =>
          r.selector.includes(".cb-ref-screen .cb-listdetail[data-fit]") &&
          r.decls.display === "none",
      ),
    ).toBe(true);
  });
});

describe("the compact ActionRow fills the row (spec §4.4)", () => {
  it("reserves no scrollbar gutter and drops the empty status line", () => {
    const compact = parseCss(css("templates.css")).filter(
      (r) => r.at === "not all and (min-width: 600px)",
    );
    expect(compact.find((r) => r.selector === ".cb-actionrow")?.decls["scrollbar-gutter"]).toBe(
      "auto",
    );
    expect(
      compact.find((r) => r.selector === ".cb-actionrow .cb-actionrow-info:empty")?.decls.display,
    ).toBe("none");
  });
});

describe("the detail pane's least width (spec §6.47)", () => {
  it("holds detailMin in two panes and lets go of it in the stack and on segments", () => {
    region({ detail: <p>ITEM</p> });
    expect(part("list-detail")?.getAttribute("style")).toContain("--cb-ld-detail: 360px");
    const rules = parseCss(css("templates.css"));
    const detail = (at: string | null, sel: string) =>
      rules.find((r) => r.at === at && r.selector === sel)?.decls["min-width"];
    expect(detail(null, ".cb-listdetail-detail")).toBe("var(--cb-ld-detail, 0)");
    for (const fit of [580, 680]) {
      const stack = rules.filter(
        (r) => r.at === `cb-ld (max-width: ${fit - 1}px)` && r.selector.includes("detail"),
      );
      expect(stack.some((r) => r.decls["min-width"] === "0")).toBe(true);
    }
    for (const seg of ["(horizontal-viewport-segments: 2)", "(vertical-viewport-segments: 2)"]) {
      expect(
        rules.some(
          (r) =>
            r.at === seg &&
            r.selector.includes(".cb-listdetail-detail") &&
            r.decls["min-width"] === "0",
        ),
      ).toBe(true);
    }
  });
});
