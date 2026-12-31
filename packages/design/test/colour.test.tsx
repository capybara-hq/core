import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Badge, DesignProvider, Dither, ListPage, ObjectRow } from "../src/index";
import { parseCss } from "./css-rules";

// The colour roles (spec §2.3, unslop audit 2026-11-03): orange is the primary action, focus and
// the current location; yellow needs attention; red is failure; selection is neutral.

afterEach(cleanup);

const style = (file: string) =>
  readFileSync(resolve(import.meta.dirname, "../src/styles", file), "utf8");
const tokens = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../docs/design/tokens.json"), "utf8"),
) as {
  color: Record<string, { dark: string; light: string }>;
  contrast: [string, string, number][];
};
/** The declarations of the first rule whose selector is exactly `selector`. */
function rule(css: string, selector: string): string {
  const at = css.indexOf(`\n${selector} {`);
  if (at < 0) throw new Error(`no rule ${selector}`);
  const open = css.indexOf("{", at);
  return css.slice(open + 1, css.indexOf("}", open));
}
const zh = (ui: React.ReactElement) => render(<DesignProvider locale="zh">{ui}</DesignProvider>);

describe("selection is neutral", () => {
  it("a checked radio card: selected ground + line-strong border; the dot stays accent", () => {
    const css = style("controls.css");
    const card = rule(css, '.cb-radio[data-variant="card"][data-state="checked"]');
    expect(card).toContain("background: var(--cb-selected)");
    expect(card).toContain("border-color: var(--cb-line-strong)");
    expect(card).not.toContain("accent");
    expect(rule(css, '.cb-radio[data-state="checked"] .cb-box::after')).toContain(
      "background: var(--cb-accent)",
    );
  });

  it("the palette's selected row: selected ground + line-strong outline, no accent", () => {
    const row = rule(style("overlays.css"), '.cb-palette-item[data-selected="true"]');
    expect(row).toContain("background: var(--cb-selected)");
    expect(row).toContain("outline: 1px solid var(--cb-line-strong)");
    expect(row).not.toContain("accent");
  });

  it("the waterfall's selected row: selected ground + a neutral left marker", () => {
    const row = rule(style("display.css"), '.cb-waterfall-row[aria-selected="true"]');
    expect(row).toContain("background: var(--cb-selected)");
    expect(row).toContain("box-shadow: inset 2px 0 0 var(--cb-ink)");
    expect(row).not.toMatch(/accent|fail/);
  });
});

describe("empty lists show one primary", () => {
  const header = {
    path: [{ label: "capybara" }],
    title: "技能",
    actions: [
      { label: "导出", variant: "default" as const, onSelect: () => {} },
      { label: "上传技能", variant: "primary" as const, onSelect: () => {} },
    ],
  };

  it("the head primary hides while the empty state carries a primary action", () => {
    zh(
      <ListPage
        header={header}
        empty={{
          text: "还没有技能。",
          action: { label: "上传技能", variant: "primary", onSelect: () => {} },
        }}
      />,
    );
    expect(screen.getAllByRole("button", { name: "上传技能" })).toHaveLength(1);
    expect(document.querySelector('[data-part="empty-state"]')?.textContent).toContain("上传技能");
    // The head's other actions stay.
    expect(screen.getByRole("button", { name: "导出" })).toBeTruthy();
  });

  it("the head primary stays when the empty state has no primary action", () => {
    zh(<ListPage header={header} empty={{ text: "还没有技能。" }} />);
    expect(screen.getAllByRole("button", { name: "上传技能" })).toHaveLength(1);
  });

  it("the head primary stays while the list has rows or is loading", () => {
    zh(<ListPage header={header}>x</ListPage>);
    expect(screen.getAllByRole("button", { name: "上传技能" })).toHaveLength(1);
    cleanup();
    zh(
      <ListPage
        header={header}
        loading
        empty={{ text: "空", action: { label: "上传技能", variant: "primary" } }}
      />,
    );
    expect(screen.getAllByRole("button", { name: "上传技能" })).toHaveLength(1);
  });
});

describe("attention is a yellow text mark", () => {
  it("Badge tone warn: warn text, no border, no fill", () => {
    zh(<Badge tone="warn">敏感</Badge>);
    expect(screen.getByText("敏感").getAttribute("data-tone")).toBe("warn");
    const mark = rule(style("display.css"), '.cb-badge[data-tone="warn"]');
    expect(mark).toContain("color: var(--cb-warn)");
    expect(mark).toContain("border-color: transparent");
    expect(mark).toContain("padding: 0");
    expect(mark).not.toContain("background");
  });

  it("an ObjectRow warn chip is the same mark", () => {
    zh(<ObjectRow mark={{ text: "d" }} name="demo" chips={[{ label: "敏感", tone: "warn" }]} />);
    expect(screen.getByText("敏感").getAttribute("data-tone")).toBe("warn");
    const chip = rule(style("templates.css"), '.cb-object-chip[data-tone="warn"]');
    expect(chip).toContain("color: var(--cb-warn)");
    expect(chip).toContain("border-color: transparent");
    expect(chip).toContain("padding: 0");
    expect(chip).not.toContain("background");
  });
});

describe("the login dither is greyscale", () => {
  it("draws no accent squares", () => {
    const { container } = render(<Dither side="left" seed={7} />);
    expect((container.querySelector("path")?.getAttribute("d") ?? "").length).toBeGreaterThan(0);
    expect(container.querySelector("[data-accent]")).toBeNull();
    expect(style("display.css")).not.toContain("data-accent");
  });
});

describe("field placeholders", () => {
  const controls = parseCss(style("controls.css"));
  const paint = (selector: string) =>
    controls.find((r) => r.selector.split(", ").includes(selector))?.decls;

  it("keeps dark faint and uses muted on the light field", () => {
    expect(paint(":root")?.["--cb-field-placeholder"]).toBe("var(--cb-faint)");
    expect(paint(':root[data-theme="light"]')?.["--cb-field-placeholder"]).toBe("var(--cb-muted)");
  });

  it("limits the theme choice to enabled input, textarea and select hints", () => {
    const consumers = controls
      .filter((r) => r.decls.color === "var(--cb-field-placeholder)")
      .flatMap((r) => r.selector.split(", "));
    expect(consumers).toEqual([
      ".cb-input > input:enabled::placeholder",
      ".cb-textarea > textarea:enabled::placeholder",
      '.cb-select:enabled .cb-select-label[data-placeholder="true"]',
    ]);
    for (const selector of [
      ".cb-input input::placeholder",
      ".cb-textarea textarea::placeholder",
      '.cb-select-label[data-placeholder="true"]',
    ]) {
      expect(paint(selector)?.color).toBe("var(--cb-faint)");
    }
    expect(rule(style("conversation.css"), ".cb-composer-input::placeholder")).toContain(
      "color: var(--cb-faint)",
    );
  });
});

describe("dark theme legibility", () => {
  it("disabled, card hairline and scrollbar thumb are tokens", () => {
    expect(tokens.color.disabled).toBeDefined();
    expect(tokens.color["line-card"]?.dark).toBe("rgba(255,255,255,0.0627)");
    expect(tokens.color["scroll-thumb"]?.dark).toBe("rgba(255,255,255,0.15)");
    expect(tokens.color["scroll-thumb"]?.light).toBeDefined();
  });

  it("check:tokens holds muted at 4.5:1 and disabled at 3:1 on every ground they sit on", () => {
    const pairs = tokens.contrast.map(([a, b, f]) => `${a}/${b}/${f}`);
    for (const ground of ["bg", "panel", "panel-2", "raised", "selected", "hover"]) {
      expect(pairs).toContain(`muted/${ground}/4.5`);
    }
    for (const ground of ["bg", "panel", "hover", "selected"]) {
      expect(pairs).toContain(`disabled/${ground}/3`);
    }
  });

  it("disabled controls use the disabled token; a bordered one keeps its line border", () => {
    const css = style("controls.css");
    const btn = rule(css, ".cb-btn:disabled");
    expect(btn).toContain("color: var(--cb-disabled)");
    // disabled never adds a border (F12): a default button keeps its own line, a ghost stays bare
    expect(btn).not.toContain("border-color");
    expect(rule(css, ".cb-btn")).toContain("border: 1px solid var(--cb-line)");
    const field = rule(
      css,
      '.cb-input[data-state="disabled"],\n.cb-select[data-state="disabled"],\n.cb-textarea[data-state="disabled"]',
    );
    expect(field).toContain("color: var(--cb-disabled)");
    expect(field).toContain("border-color: var(--cb-line)");
  });

  it("cards draw the line-card hairline", () => {
    expect(rule(style("controls.css"), ".cb-card")).toContain(
      "border: 1px solid var(--cb-line-card)",
    );
    expect(rule(style("shell.css"), ".cb-stat-card")).toContain(
      "box-shadow: inset 0 0 0 1px var(--cb-line-card)",
    );
    expect(rule(style("templates.css"), ".cb-form-section-fields")).toContain(
      "box-shadow: inset 0 0 0 1px var(--cb-line-card)",
    );
  });

  it("scrollbars use the scroll-thumb token", () => {
    expect(rule(style("base.css"), "html")).toContain(
      "scrollbar-color: var(--cb-scroll-thumb) transparent",
    );
  });

  it("path segments are muted (separators stay faint); KeyValue keys are not overridden to faint", () => {
    const shell = style("shell.css");
    expect(rule(shell, ".cb-pageheader-path-seg")).toContain("color: var(--cb-muted)");
    expect(rule(shell, ".cb-pageheader-path-sep")).toContain("color: var(--cb-faint)");
    expect(rule(style("conversation-page.css"), ".cb-title-path-seg")).toContain(
      "color: var(--cb-muted)",
    );
    expect(style("conversation.css")).not.toMatch(/\n\.cb-kv-key \{/);
  });
});

it("keeps toggle tracks, marks and disabled states distinct in forced colors", () => {
  const forced = parseCss(style("controls.css")).filter((r) => r.at === "(forced-colors: active)");
  const paint = (selector: string) =>
    forced.find((r) => r.selector.split(", ").includes(selector))?.decls;
  for (const selector of [
    ".cb-switch[data-state]",
    ".cb-check[data-state] input + .cb-box",
    ".cb-radio[data-state] input + .cb-box",
  ]) {
    expect(paint(selector)).toMatchObject({
      "forced-color-adjust": "none",
      color: "CanvasText",
      background: "Canvas",
    });
  }
  expect(paint(".cb-switch::before")).toMatchObject({ border: "1px solid currentColor" });
  for (const mark of [
    ".cb-switch[data-state] .cb-switch-thumb",
    '.cb-radio[data-state="checked"] .cb-box::after',
  ]) {
    expect(paint(mark)).toMatchObject({ background: "currentColor" });
  }
  for (const disabled of [
    ".cb-switch:disabled",
    ".cb-radio input:disabled + .cb-box",
    ".cb-check input:disabled + .cb-box",
  ]) {
    expect(paint(disabled)).toMatchObject({ color: "GrayText" });
  }
  for (const focus of [
    ".cb-switch:focus-visible",
    ".cb-check input:focus-visible + .cb-box",
    ".cb-radio input:focus-visible + .cb-box",
  ]) {
    expect(paint(focus)).toMatchObject({ "outline-color": "Highlight" });
  }
});

it("marks files unavailable at the selection limit in forced colors", () => {
  const forced = parseCss(style("project-file-picker.css")).filter(
    (r) => r.at === "(forced-colors: active)",
  );
  for (const part of [".cb-pfp-name", ".cb-pfp-size", ".cb-type-badge", ".cb-box"]) {
    const selector = `.cb-pfp-row[data-disabled="true"] ${part}`;
    const rules = forced.filter((r) => r.selector.split(", ").includes(selector));
    expect(rules.some((r) => r.decls.color === "GrayText")).toBe(true);
    if (part === ".cb-type-badge" || part === ".cb-box") {
      expect(rules.some((r) => r.decls["border-color"] === "GrayText")).toBe(true);
    }
  }
});

it("distinguishes composer menu focus from the selected effort in forced colors", () => {
  const forced = style("conversation-page.css")
    .split("@media (forced-colors: active) {")
    .slice(1)
    .map((block) => block.split("\n}")[0])
    .join("\n");
  expect(forced).toMatch(
    /\.cb-cmenu-item\[data-highlighted\]:not\(\[data-quiet-focus="true"\]\),\s*\.cb-cmenu-segment\[data-highlighted\] \{[^}]*outline: 2px solid Highlight;[^}]*outline-offset: -2px;/,
  );
  expect(forced).toMatch(
    /\.cb-cmenu-segment\[aria-checked="true"\] \{[^}]*text-decoration: underline;/,
  );
  expect(forced).toMatch(
    /\.cb-cmenu-item\[data-disabled\],\s*\.cb-cmenu-item\[data-disabled\] \.cb-cmenu-desc,\s*\.cb-cmenu-segment\[data-disabled\] \{[^}]*color: GrayText;/,
  );
});

it("marks the selected segment independently of the hover fill without changing layout", () => {
  const css = style("display.css");
  const marker = rule(css, '.cb-seg[data-state="selected"]::after');
  expect(marker).toContain("position: absolute");
  expect(marker).toContain("border: 1px solid var(--cb-line-soft)");
  const active = rule(css, '.cb-seg[data-state="selected"]');
  expect(active).toContain("box-shadow: var(--cb-shadow-segment)");
  expect(active).toContain("background: var(--cb-segment-active)");
  expect(active).toContain("font-weight: 600");
  expect(css).toMatch(/@media \(forced-colors: active\)[^{]*\{\s*\.cb-seg[^}]*Highlight/);
});

it("breaks arbitrary argument strings only in conversation grids", () => {
  const css = style("conversation.css");
  expect(css).not.toMatch(/\n\.cb-kv-value\s*\{[^}]*word-break:\s*break-all/);
  expect(rule(css, '.cb-kv[data-part="kv"] .cb-kv-value')).toContain("word-break: break-all");
});

it("keeps organization counts visible in wrapping detail rows", () => {
  const css = style("display.css");
  expect(rule(css, '.cb-kv[data-wrap="true"] .cb-status')).toContain("white-space: normal");
  expect(rule(css, ".cb-status")).toContain("white-space: nowrap");
});

it("lets focused controls paint outside its wrapping value without changing clipped rows", () => {
  const css = style("display.css");
  expect(rule(css, '.cb-kv[data-wrap="true"] .cb-kv-value:has(:focus-visible)')).toContain(
    "overflow: visible",
  );
  expect(rule(css, ".cb-kv-value")).toContain("overflow: hidden");
});
