import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesignProvider, Markdown } from "../src/index";

afterEach(cleanup);

const wrap = (ui: React.ReactElement, locale: "zh" | "en" = "zh") =>
  render(<DesignProvider locale={locale}>{ui}</DesignProvider>);

const table = (rows: number) =>
  [
    "| a | b |",
    "| --- | ---: |",
    ...Array.from({ length: rows }, (_, i) => `| r${i} | ${i} |`),
  ].join("\n");

describe("Markdown (design spec §6.16.4)", () => {
  it.each([
    [1, 9, 1],
    [1, 10, 2],
    [99, 2, 3],
    [1000, 1, 4],
  ])("reserves marker digits from start %i over %i items", (start, count, digits) => {
    const text = Array.from({ length: count }, (_, i) => `${start + i}. item`).join("\n");
    const { container } = wrap(<Markdown text={text} />);
    const list = container.querySelector("ol");
    expect(list?.start).toBe(start);
    expect(list?.style.getPropertyValue("--cb-list-digits")).toBe(String(digits));
  });

  it("renders raw HTML as text, never as elements", () => {
    const { container } = wrap(<Markdown text={"<script>alert(1)</script>\n\nhi <b>x</b>"} />);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
    expect(container.textContent).toContain("<b>x</b>");
  });

  it("renders no anchor for a javascript: link, keeping its text", () => {
    const { container } = wrap(<Markdown text="[x](javascript:alert(1)) and [y](/relative)" />);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toContain("x");
    expect(container.textContent).toContain("y");
  });

  it("opens an http(s) link in a new tab without opener or referrer", () => {
    wrap(<Markdown text="[x](https://a.test)" />);
    const a = screen.getByRole("link", { name: "x" });
    expect(a.getAttribute("href")).toBe("https://a.test");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("resolves reference links with the same rule", () => {
    const { container } = wrap(
      <Markdown text={"[ok][a] [bad][b]\n\n[a]: https://a.test\n[b]: javascript:alert(1)"} />,
    );
    expect(container.querySelectorAll("a")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "ok" }).getAttribute("href")).toBe("https://a.test");
  });

  it("never loads images: an http(s) image is a link with its alt text", () => {
    const { container } = wrap(
      <Markdown text={"![chart](https://a.test/c.png) ![local](file.png)"} />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("link", { name: "chart" }).getAttribute("href")).toBe(
      "https://a.test/c.png",
    );
    expect(container.textContent).toContain("local");
  });

  it("caps a table at 200 rows and says how many are left", () => {
    const { container } = wrap(<Markdown text={table(300)} />);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(200);
    expect(screen.getByText("还有 100 行")).toBeTruthy();
    cleanup();
    wrap(<Markdown text={table(201)} />, "en");
    expect(screen.getByText("1 more row")).toBeTruthy();
  });

  it("aligns columns as the delimiter row says and marks the parts", () => {
    const { container } = wrap(<Markdown text={table(1)} />);
    expect(container.querySelector('[data-part="md-table"]')).not.toBeNull();
    expect(container.querySelector('[data-part="md-table-head"]')).not.toBeNull();
    const cells = container.querySelectorAll("tbody td");
    expect(cells[1]?.getAttribute("data-align")).toBe("right");
  });

  it("renders a path chip for inline code naming a file output", async () => {
    const open = vi.fn();
    const paths = new Set(["reports/a.xlsx"]);
    wrap(<Markdown text="see `reports/a.xlsx` and `x.py`" paths={paths} onOpenPath={open} />);
    const chip = screen.getByRole("button", { name: "reports/a.xlsx" });
    expect(chip.getAttribute("data-part")).toBe("file-chip");
    await userEvent.click(chip);
    expect(open).toHaveBeenCalledWith("reports/a.xlsx");
    expect(screen.getByText("x.py").tagName).toBe("CODE");
  });

  it("renders a path chip for plain text naming a file output", () => {
    const paths = new Set(["reports/a.xlsx"]);
    wrap(<Markdown text="result in reports/a.xlsx, done" paths={paths} onOpenPath={() => {}} />);
    expect(screen.getByRole("button", { name: "reports/a.xlsx" })).toBeTruthy();
    expect(screen.getByText(/result in/).textContent).toContain(", done");
  });

  it("keeps plain inline code when the path names no file output", () => {
    wrap(<Markdown text="see `reports/a.xlsx`" onOpenPath={() => {}} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("reports/a.xlsx").tagName).toBe("CODE");
  });

  it("maps headings # to ### onto h3 to h5", () => {
    const { container } = wrap(<Markdown text={"# Title\n\n## Sub\n\n### Third\n\n#### Deep"} />);
    expect(container.querySelector("h3")?.textContent).toBe("Title");
    expect(container.querySelector("h4")?.textContent).toBe("Sub");
    expect(container.querySelectorAll("h5")).toHaveLength(2);
    expect(container.querySelector("h1, h2")).toBeNull();
    expect(container.querySelector("h3")?.getAttribute("data-part")).toBe("prose-heading");
  });

  it("renders lists, quotes, code blocks, emphasis, strong and breaks", () => {
    const { container } = wrap(
      <Markdown
        text={
          "1. one\n2. **two**\n\n- *a*\n- ~~b~~\n\n> quote\n\n```py\nprint(1)\n```\n\n---\n\nend `c`"
        }
      />,
    );
    expect(container.querySelector("ol li strong")?.textContent).toBe("two");
    expect(container.querySelector("ul li em")?.textContent).toBe("a");
    expect(container.querySelector("del")?.textContent).toBe("b");
    expect(container.querySelector("blockquote")?.textContent).toContain("quote");
    expect(container.querySelector("pre code")?.textContent).toBe("print(1)");
    expect(container.querySelector("hr")).not.toBeNull();
    expect(container.querySelector('[data-part="inline-code"]')?.textContent).toBe("c");
  });

  it("survives deeply nested input", () => {
    const deep = `${"> ".repeat(500)}x`;
    const { container } = wrap(<Markdown text={deep} />);
    expect(container.textContent).toContain("x");
  });
  // CommonMark's flanking rules refuse `**` between a CJK letter and CJK punctuation; the renderer
  // parses with the CJK-friendly amendment (micromark-extension-cjk-friendly).
  it.each([
    ["我按 **「构建 AI Agent 的框架/运行时 SDK」** 来调研", "「构建 AI Agent 的框架/运行时 SDK」"],
    ["按**「框架」**来", "「框架」"],
    ["**（注意）**这里", "（注意）"],
    ["这是**重点**。", "重点"],
    ['**"引号"**测试', '"引号"'],
    ["**“引号”**测试", "“引号”"],
    ["《**书名**》", "书名"],
  ])("renders %s with strong text next to CJK punctuation", (text, strong) => {
    const { container } = wrap(<Markdown text={text} />);
    expect(container.querySelector("strong")?.textContent).toBe(strong);
    expect(container.textContent).not.toContain("*");
  });

  it("renders strikethrough next to CJK punctuation", () => {
    const { container } = wrap(<Markdown text="按~~「旧」~~来" />);
    expect(container.querySelector("del")?.textContent).toBe("「旧」");
  });

  it("keeps CommonMark's literal cases literal and code untouched", () => {
    // Delimiters surrounded by spaces never flank, CJK or not.
    const spaced = wrap(<Markdown text="a ** b ** c" />).container;
    expect(spaced.querySelector("strong")).toBeNull();
    expect(spaced.textContent).toBe("a ** b ** c");
    cleanup();
    const code = wrap(<Markdown text={"`**x**` and\n\n```\n按**「框架」**来\n```"} />).container;
    expect(code.querySelector("strong")).toBeNull();
    expect(code.querySelector("code")?.textContent).toBe("**x**");
    expect(code.textContent).toContain("按**「框架」**来");
    cleanup();
    // Between alphanumerics `**` both opens and closes (plain CommonMark too): 2<strong>3</strong>4.
    const digits = wrap(<Markdown text="2**3**4" />).container;
    expect(digits.querySelector("strong")?.textContent).toBe("3");
    expect(digits.textContent).toBe("234");
  });
});

describe("conservative dollar delimiters", () => {
  it.each([
    "价格 $5 到 $10",
    "价格 $5到$10",
    "$HOME 和 $PATH",
    "echo $HOME:$PATH",
    "$x^2$3",
    "$ x^2$",
    "$x^2 $",
    "$x^2",
    "费用 $",
    "$some words$",
  ])("leaves %s intact", (text) => {
    const { container } = wrap(<Markdown text={text} />);
    expect(container.textContent).toBe(text);
    expect(container.querySelector("math")).toBeNull();
  });
  it("keeps code and separate paragraphs out of formulas", () => {
    const { container } = wrap(
      <Markdown text={"`$x^2$`\n\n```sh\necho $HOME $PATH\n```\n\n$x^2\n\ny$"} />,
    );
    expect(container.querySelector("math")).toBeNull();
    expect(container.querySelector("code")?.textContent).toBe("$x^2$");
    expect(container.textContent).toContain("echo $HOME $PATH");
    expect(container.textContent).toContain("$x^2y$");
  });
  it("renders a completed formula next to Chinese after unrelated dollars", async () => {
    const { container, rerender } = wrap(<Markdown text={"$HOME 和 $PATH，计算$x^2"} />);
    expect(container.textContent).toBe("$HOME 和 $PATH，计算$x^2");
    rerender(
      <DesignProvider locale="zh">
        <Markdown text={"$HOME 和 $PATH，计算$x^2$得到$$y$$。\n\n$$\n\\frac{1}{2}\n$$"} />
      </DesignProvider>,
    );
    await vi.waitFor(() => expect(container.querySelectorAll("math")).toHaveLength(3));
    expect(container.textContent).toContain("$HOME 和 $PATH，计算");
    expect(container.querySelector("msup")).toBeTruthy();
    expect(container.querySelector("mfrac")).toBeTruthy();
  });
});

describe("currency, shell text and math in the same renderer", () => {
  it.each([
    ["$foo_bar/$baz", 0, "$foo_bar/$baz"],
    ["$user_id:$group_id", 0, "$user_id:$group_id"],
    ["$10/mo ($USD)", 0, "$10/mo ($USD)"],
    ["价格$10/mo，含$tax", 0, "价格$10/mo，含$tax"],
    ["$$100 and $$200", 0, "$$100 and $$200"],
    ["$$100", 0, "$$100"],
    ["$x^2$_extra", 0, "$x^2$_extra"],
    ["$$x^2$$foo", 0, "$$x^2$$foo"],
    ["`$x^2$`", 0, "$x^2$"],
    ["| price | expr |\n|---|---|\n| $10/mo ($USD) | $x^2$ |", 1, "$10/mo ($USD)"],
    ["中文紧贴$x^2$仍正常", 1, "仍正常"],
    ["$$x^2+y^2$$", 1, ""],
    ["$$\n\\sqrt{4}\n$$", 1, ""],
    ["$\\notARealCommand{2}$", 0, "$\\notARealCommand{2}$"],
    ["$$\n\\notARealCommand{2}\n$$", 0, "$$\n\\notARealCommand{2}\n$$"],
  ] as const)("classifies %s", async (text, count, literal) => {
    const { container } = wrap(<Markdown text={text} />);
    if (count)
      await vi.waitFor(() => expect(container.querySelectorAll("math")).toHaveLength(count));
    else expect(container.querySelector("math")).toBeNull();
    expect(container.textContent).toContain(literal);
  });
  it("keeps open fences literal across streaming frames and renders synchronously once warm", async () => {
    const { container, rerender } = wrap(<Markdown text="$x^2$" />);
    await vi.waitFor(() => expect(container.querySelector("math")).toBeTruthy());
    for (const text of ["$$\nx", "$$\nx^", "$$\nx^2"]) {
      rerender(
        <DesignProvider locale="zh">
          <Markdown text={text} />
        </DesignProvider>,
      );
      expect(container.textContent).toBe(text);
      expect(container.querySelector("math")).toBeNull();
    }
    rerender(
      <DesignProvider locale="zh">
        <Markdown text={"$$\nx^2\n$$"} />
      </DesignProvider>,
    );
    expect(container.querySelector("math")).toBeTruthy();
  });
});
