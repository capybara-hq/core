import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Checklist,
  CodeBlock,
  DesignProvider,
  EmbedFrame,
  IoBlock,
  Tabs,
  Timeline,
  TimelineItem,
  ToolCallRow,
} from "../src/index";

afterEach(cleanup);

const wrap = (ui: React.ReactElement, locale: "zh" | "en" = "zh") =>
  render(<DesignProvider locale={locale}>{ui}</DesignProvider>);

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

describe("Timeline", () => {
  it("列表语义，每项带标记类型", () => {
    const { container } = wrap(
      <Timeline label="本轮步骤">
        <TimelineItem mark="dot">a</TimelineItem>
        <TimelineItem mark="hollow">b</TimelineItem>
        <TimelineItem mark="running">c</TimelineItem>
        <TimelineItem mark="error">d</TimelineItem>
      </Timeline>,
    );
    const list = screen.getByRole("list", { name: "本轮步骤" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);
    for (const m of ["dot", "hollow", "running", "error"]) {
      expect(container.querySelector(`[data-mark="${m}"]`)).toBeTruthy();
    }
  });
});

describe("aria-controls 只指向存在的元素", () => {
  /** 按钮的 aria-controls（若有）必须指向文档里存在的元素；返回它是否存在。 */
  const controls = (btn: HTMLElement): boolean => {
    const id = btn.getAttribute("aria-controls");
    if (id === null) return false;
    expect(document.getElementById(id), `aria-controls=${id}`).not.toBeNull();
    return true;
  };
  it("ToolCallRow：收起时不带 aria-controls（面板不在 DOM），展开后带上", async () => {
    for (const el of [<ToolCallRow key="c" name="tool" status="done" input="{}" />]) {
      wrap(el);
      const btn = screen.getAllByRole("button")[0] as HTMLElement;
      expect(controls(btn)).toBe(false);
      await userEvent.click(btn);
      expect(controls(btn)).toBe(true);
      cleanup();
    }
  });
});

describe("ToolCallRow", () => {
  it("默认只显示一行，展开后显示 IN / OUT", async () => {
    wrap(
      <ToolCallRow
        name="plugin__slack__search"
        summary="搜索 #feedback 本周消息 · 42 条"
        status="done"
        input='{"q":"feedback"}'
        output="42 results"
      />,
    );
    const head = screen.getByRole("button", { name: /plugin__slack__search/ });
    expect(head.textContent).toContain("搜索 #feedback 本周消息 · 42 条");
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("IN")).toBeNull();
    expect(screen.queryByText("OUT")).toBeNull();
    await userEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("IN")).toBeTruthy();
    expect(screen.getByText("OUT")).toBeTruthy();
    expect(screen.getByText('{"q":"feedback"}')).toBeTruthy();
    expect(screen.getByText("42 results")).toBeTruthy();
  });
  it("运行中显示状态、无 OUT", () => {
    wrap(<ToolCallRow name="t" status="running" input="{}" defaultExpanded />);
    expect(screen.getByText(/运行中/)).toBeTruthy();
    expect(screen.queryByText("OUT")).toBeNull();
  });
  it("出错与已取消显示状态", () => {
    const { container } = wrap(<ToolCallRow name="t" status="error" input="{}" output="boom" />);
    expect(container.querySelector('[data-status="error"]')).toBeTruthy();
    expect(screen.getByText(/失败/)).toBeTruthy();
    cleanup();
    wrap(<ToolCallRow name="t" status="cancelled" input="{}" />, "en");
    expect(screen.getByText(/Cancelled/)).toBeTruthy();
  });
  it("输出被截断时提供「查看全部」", async () => {
    const onShowAll = vi.fn();
    wrap(
      <ToolCallRow
        name="t"
        status="done"
        input="{}"
        output="part"
        outputTruncated
        onShowAll={onShowAll}
        defaultExpanded
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "查看全部输出" }));
    expect(onShowAll).toHaveBeenCalledTimes(1);
  });
});

describe("IoBlock", () => {
  it("draws the whole text, with no control while it fits", () => {
    wrap(<IoBlock label="IN" text={lines(12)} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText(/line 12/)).toBeTruthy();
  });
});

describe("Checklist", () => {
  it("an item with an id carries data-ui-item; one with an open target is a link button", async () => {
    const open = vi.fn();
    const { container } = wrap(
      <Checklist
        items={[
          { text: "Draft", status: "completed", id: "t1" },
          { text: "Review", status: "pending", id: "t2", onOpen: open },
        ]}
      />,
    );
    expect(container.querySelector('[data-ui-item="t1"]')?.textContent).toContain("Draft");
    await userEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(open).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Draft" })).toBeNull();
  });

  it("in_progress 高亮（aria-current），completed 带划线语义", () => {
    const { container } = wrap(
      <Checklist
        label="任务"
        items={[
          { text: "读需求", status: "completed" },
          { text: "写测试", status: "in_progress" },
          { text: "实现", status: "pending" },
        ]}
      />,
    );
    const items = within(screen.getByRole("list", { name: "任务" })).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[1]?.getAttribute("aria-current")).toBe("step");
    expect(items[0]?.getAttribute("aria-current")).toBeNull();
    expect(items[1]?.getAttribute("data-status")).toBe("in_progress");
    // 划线语义：<s>（HTML-AAM 映射为 deletion），只用于已完成项
    const struck = container.querySelectorAll("s");
    expect(struck).toHaveLength(1);
    expect(struck[0]?.textContent).toBe("读需求");
    expect(items[0]?.getAttribute("data-status")).toBe("completed");
    // 状态文字供读屏
    expect(within(items[0] as HTMLElement).getByText("已完成")).toBeTruthy();
    expect(within(items[1] as HTMLElement).getByText("进行中")).toBeTruthy();
  });
});

describe("CodeBlock", () => {
  it("等宽代码块与语言标注", () => {
    const { container } = wrap(<CodeBlock language="ts" text="const a = 1;" />);
    expect(container.querySelector("pre code")?.textContent).toBe("const a = 1;");
    expect(screen.getByText("ts")).toBeTruthy();
  });

  it("a title and 复制 share one head; copying reads 已复制, then the label returns", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    try {
      const { container } = wrap(
        <CodeBlock title="应用 manifest" language="yaml" text={"name: x\n"} copyable />,
      );
      const head = container.querySelector('[data-part="code-block-head"]') as HTMLElement;
      expect(within(head).getByText("应用 manifest")).toBeTruthy();
      expect(within(head).getByText("yaml")).toBeTruthy();
      // the bare language label is not drawn a second time
      expect(container.querySelector(".cb-code-lang")).toBeNull();
      await userEvent.click(within(head).getByRole("button", { name: "复制" }));
      expect(writeText).toHaveBeenCalledWith("name: x\n");
      expect(within(head).getByRole("button", { name: "已复制" })).toBeTruthy();
      expect(container.querySelector('[data-part="code-block"]')?.getAttribute("data-state")).toBe(
        "copied",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("only puts overflowing code in the tab order as text, width and fonts change", () => {
    const fonts = new EventTarget();
    const fontListeners = vi.spyOn(fonts, "addEventListener");
    const listeners = vi.spyOn(window, "addEventListener");
    let observations = 0;
    Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
    let resize: (() => void) | undefined;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private callback: () => void) {}
        observe(_el: Element, options?: ResizeObserverOptions) {
          if (!options?.box) {
            observations++;
            resize = this.callback;
          }
        }
        disconnect() {}
      },
    );
    try {
      const { container, rerender } = render(<CodeBlock text="x" />);
      const pre = container.querySelector("pre") as HTMLPreElement;
      let width = 200;
      let glyph = 10;
      Object.defineProperties(pre, {
        clientWidth: { get: () => width },
        scrollWidth: { get: () => Math.max(width, glyph * (pre.textContent?.length ?? 0)) },
      });
      expect(pre.hasAttribute("tabindex")).toBe(false);
      rerender(<CodeBlock text={"x".repeat(21)} />);
      expect(pre.tabIndex).toBe(0);
      width = 210;
      act(() => resize?.());
      expect(pre.hasAttribute("tabindex")).toBe(false);
      glyph = 12;
      act(() => {
        fonts.dispatchEvent(new Event("loadingdone"));
      });
      expect(pre.tabIndex).toBe(0);
      glyph = 10;
      fireEvent.resize(window);
      expect(pre.hasAttribute("tabindex")).toBe(false);
      width = 200;
      fireEvent.resize(window);
      expect(pre.tabIndex).toBe(0);
      rerender(<CodeBlock text="x" />);
      expect(pre.hasAttribute("tabindex")).toBe(false);
      expect(fireEvent.keyDown(pre, { key: "ArrowRight" })).toBe(true);
      // Streaming text should only remeasure the code, keeping the original subscriptions.
      expect(observations).toBe(1);
      expect(fontListeners).toHaveBeenCalledTimes(1);
      expect(listeners.mock.calls.filter(([type]) => type === "resize")).toHaveLength(1);
    } finally {
      listeners.mockRestore();
      Reflect.deleteProperty(document, "fonts");
      vi.unstubAllGlobals();
    }
  });

  it("tabs from Copy to the code and scrolls only on plain horizontal arrows", async () => {
    const block = (text: string) => (
      <DesignProvider locale="en">
        <CodeBlock text={text} copyable />
      </DesignProvider>
    );
    const { container, rerender } = render(block("short"));
    const pre = container.querySelector("pre") as HTMLPreElement;
    Object.defineProperties(pre, { clientWidth: { value: 160 }, scrollWidth: { value: 255 } });
    rerender(block("x".repeat(30)));
    expect(screen.getByRole("group", { name: /left and right arrow keys/ })).toBe(pre);
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy" }));
    await userEvent.tab();
    expect(document.activeElement).toBe(pre);
    for (const modifier of ["ctrlKey", "shiftKey", "altKey", "metaKey"]) {
      expect(fireEvent.keyDown(pre, { key: "ArrowRight", [modifier]: true })).toBe(true);
    }
    for (const key of ["ArrowDown", "PageUp", "Home", "End"]) {
      expect(fireEvent.keyDown(pre, { key })).toBe(true);
    }
    expect(pre.scrollLeft).toBe(0);
    expect(fireEvent.keyDown(pre, { key: "ArrowRight" })).toBe(false);
    expect(pre.scrollLeft).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) fireEvent.keyDown(pre, { key: "ArrowRight" });
    expect(pre.scrollLeft).toBe(95);
    for (let i = 0; i < 5; i++) fireEvent.keyDown(pre, { key: "ArrowLeft" });
    expect(pre.scrollLeft).toBe(0);
    expect(document.activeElement).toBe(pre);
    await userEvent.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy" }));
  });

  it("re-lays out its ancestors when its sideways scrollbar comes or goes (WebKit)", () => {
    // WebKit keeps a flex ancestor's size from before an auto scrollbar appeared, so a classic
    // scrollbar would hang below the block over the next row (the approval card's buttons).
    let report: (() => void) | undefined;
    const observed: { box?: string }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private report: () => void) {}
        observe(_el: Element, options?: { box?: string }) {
          if (options?.box) {
            report = this.report;
            observed.push(options);
          }
        }
        disconnect() {}
      },
    );
    try {
      const { container } = wrap(<CodeBlock text={"x".repeat(400)} />);
      const pre = container.querySelector("pre") as HTMLPreElement;
      // the border box: a scrollbar changes it, not the content box
      expect(observed).toEqual([{ box: "border-box" }]);
      let bar = 0;
      Object.defineProperty(pre, "offsetHeight", { get: () => 36 + bar });
      Object.defineProperty(pre, "clientHeight", { get: () => 36 });
      const set = vi.spyOn(pre.style, "setProperty");
      // no scrollbar: nothing to do
      act(() => report?.());
      expect(set).not.toHaveBeenCalled();
      // the scrollbar appears: the block's layout is dirtied once, and nothing is left inline
      bar = 15;
      act(() => report?.());
      expect(set).toHaveBeenCalledTimes(1);
      expect(set).toHaveBeenCalledWith("min-height", "1px");
      expect(pre.getAttribute("style") ?? "").toBe("");
      // the same scrollbar again (the text grew): nothing
      act(() => report?.());
      expect(set).toHaveBeenCalledTimes(1);
      // it goes: once more
      bar = 0;
      act(() => report?.());
      expect(set).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("without a clipboard the code is selected for a manual copy", async () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
    try {
      const { container } = wrap(<CodeBlock text="abc" copyable />, "en");
      await userEvent.click(screen.getByRole("button", { name: "Copy" }));
      expect(screen.getByRole("button", { name: /Ctrl\+C/ })).toBeTruthy();
      expect(window.getSelection()?.toString()).toBe(container.querySelector("pre")?.textContent);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("EmbedFrame", () => {
  it("sandbox 恰为 allow-scripts allow-forms，不含 allow-same-origin", () => {
    wrap(<EmbedFrame src="https://plugin.example/ui/board" title="看板" onMessage={() => {}} />);
    const frame = screen.getByTitle("看板") as HTMLIFrameElement;
    expect(frame.tagName).toBe("IFRAME");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("src")).toBe("https://plugin.example/ui/board");
  });
  it("高度来自 props", () => {
    wrap(<EmbedFrame src="about:blank" title="f" height={480} onMessage={() => {}} />);
    expect(screen.getByTitle("f").getAttribute("height")).toBe("480");
  });
  it("fill: no fixed height, frameless by default (the pane is its box), framed on request", () => {
    wrap(<EmbedFrame src="about:blank" title="f" height={480} fill onMessage={() => {}} />);
    const frame = screen.getByTitle("f");
    expect(frame.getAttribute("data-fill")).toBe("true");
    expect(frame.hasAttribute("height")).toBe(false);
    expect(frame.getAttribute("data-framed")).toBe("false");
    cleanup();
    wrap(<EmbedFrame src="about:blank" title="g" fill framed onMessage={() => {}} />);
    expect(screen.getByTitle("g").getAttribute("data-framed")).toBe("true");
  });
  it("without fill: a fixed height and no fill marker", () => {
    wrap(<EmbedFrame src="about:blank" title="f" onMessage={() => {}} />);
    const frame = screen.getByTitle("f");
    expect(frame.getAttribute("height")).toBe("360");
    expect(frame.hasAttribute("data-fill")).toBe(false);
    expect(frame.getAttribute("data-framed")).toBe("true");
  });
  it("只转发来自本 iframe 的 message，并暴露 frameRef", () => {
    const onMessage = vi.fn();
    const ref = createRef<HTMLIFrameElement>();
    wrap(<EmbedFrame src="about:blank" title="f" onMessage={onMessage} frameRef={ref} />);
    const frame = screen.getByTitle("f") as HTMLIFrameElement;
    expect(ref.current).toBe(frame);
    const own = frame.contentWindow as Window;
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: "other", source: window }));
      window.dispatchEvent(new MessageEvent("message", { data: "none" }));
      window.dispatchEvent(new MessageEvent("message", { data: "mine", source: own }));
    });
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage.mock.calls[0]?.[0].data).toBe("mine");
  });
  it("stays hidden until its first load, so no light blank document flashes in a dark theme", () => {
    wrap(<EmbedFrame src="about:blank" title="f" onMessage={() => {}} />);
    const frame = screen.getByTitle("f");
    expect(frame.hasAttribute("data-loaded")).toBe(false);
    fireEvent.load(frame);
    expect(frame.getAttribute("data-loaded")).toBe("true");
    // the stylesheet: hidden until loaded, and the normal scheme, never the dark theme's inherited
    // `dark` (a scheme other than the document's makes the browser paint an opaque canvas)
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/display.css"), "utf8");
    const rule = (sel: string) =>
      new RegExp(`\\n${sel.replace(/[.()[\]]/g, "\\$&")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
    expect(rule(".cb-embed")).toContain("color-scheme: normal;");
    expect(rule(".cb-embed:not([data-loaded])")).toContain("visibility: hidden;");
  });
  it("卸载时移除同一个 message 监听", () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    try {
      const onMessage = vi.fn();
      const { unmount } = wrap(<EmbedFrame src="about:blank" title="f" onMessage={onMessage} />);
      const added = add.mock.calls.filter(([type]) => type === "message").map(([, l]) => l);
      expect(added).toHaveLength(1);
      unmount();
      const removed = remove.mock.calls.filter(([type]) => type === "message").map(([, l]) => l);
      expect(removed).toContain(added[0]);
      expect(onMessage).not.toHaveBeenCalled();
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });
});

describe("Tabs badge / alert", () => {
  it("渲染 badge 与提醒标记", () => {
    wrap(
      <Tabs
        label="面板"
        value="tasks"
        items={[
          { id: "run", label: "运行", alert: true },
          { id: "tasks", label: "任务", badge: "2/4" },
        ]}
      />,
    );
    const tasks = screen.getByRole("tab", { name: /任务/ });
    expect(tasks.textContent).toContain("2/4");
    const run = screen.getByRole("tab", { name: /运行/ });
    expect(run.querySelector("[data-alert]")).toBeTruthy();
    expect(within(run).getByText("有待处理")).toBeTruthy();
    // The marker is a drawn square, not a character (design-char-icon)
    expect(run.querySelector("[data-alert]")?.textContent).toBe("有待处理");
    expect(tasks.querySelector("[data-alert]")).toBeNull();
  });
});
