import { describe, expect, it } from "vitest";
import { css, parseCss } from "./css-rules";

// Mobile layout spec §5.1: what each template's size-class form rests on. Every form is CSS (a page
// never branches on width), so the stylesheet is the thing to prove; the DOM halves are in
// list-detail.test.tsx and templates.test.tsx.

// a long selector the formatter wraps reads as one line: no space inside its parentheses
const norm = (s: string) => s.replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
const decl = (file: string, selector: string, prop: string, at: string | null = null) =>
  parseCss(css(file)).find((r) => norm(r.selector) === selector && r.at === at)?.decls[prop];

describe("template forms per size class", () => {
  it("ListPage cards: auto-fill columns of at least layout.card-min, so two once two fit", () => {
    expect(decl("card-grid.css", ".cb-card-grid", "grid-template-columns")).toBe(
      "repeat(auto-fill, minmax(min(100%, var(--cb-layout-card-min)), 1fr))",
    );
    expect(css("tokens.css")).toMatch(/--cb-layout-card-min: 280px;/);
  });

  it("FormSection: stacked by default; the 240 label column only by count and while it fits", () => {
    expect(decl("templates.css", ".cb-form-section", "grid-template-columns")).toBe(
      "minmax(0, 1fr)",
    );
    const columns =
      '.cb-template:not([data-template="SettingsPage"]) :has(> :nth-child(3 of .cb-form-section:not([hidden]))) > .cb-form-section:not([data-layout="stacked"])';
    expect(
      decl("templates.css", columns, "grid-template-columns", "cb-body (min-width: 792px)"),
    ).toBe("240px minmax(0, 1fr)");
    expect(
      decl("templates.css", columns, "grid-template-columns", "not all and (min-width: 841px)"),
    ).toBe("minmax(0, 1fr)");
  });

  it("SettingsPage: the 200 sub-nav stacks above the content by container; compact is a sticky row", () => {
    expect(
      decl(
        "templates.css",
        ".cb-settings-grid",
        "grid-template-columns",
        "cb-body (max-width: 751px)",
      ),
    ).toBe("minmax(0, 1fr)");
    // the compact query is ClassForms' (the complement of min-width 600)
    const compact = "not all and (min-width: 600px)";
    expect(decl("templates.css", ".cb-settings-nav", "position", compact)).toBe("sticky");
    expect(decl("templates.css", ".cb-settings-nav", "flex-direction", compact)).toBe("row");
    expect(decl("templates.css", ".cb-settings-nav", "overflow-x", compact)).toBe("auto");
    // the compact scroller has no space.1 top padding to pull over (#1785)
    expect(decl("templates.css", ".cb-settings-nav", "margin-top", compact)).toBe("0");
  });

  it("SettingsPage: the sub-nav stays in view from 600: a sticky column beside, a sticky row above (#1772)", () => {
    const wide = "(min-width: 600px)";
    const nav = (prop: string, at: string) => decl("templates.css", ".cb-settings-nav", prop, at);
    expect(nav("position", wide)).toBe("sticky");
    // the column rests below the scroller's space.1 top padding and sticks there too, so it
    // never moves before it sticks (#1785); it keeps its 200 (no padding), so its clipped items
    // draw their focus rings inside
    expect(nav("top", wide)).toBe("0");
    expect(nav("padding", wide)).toBeUndefined();
    expect(
      decl("templates.css", ".cb-settings-nav-item:focus-visible", "outline-offset", wide),
    ).toBe("-2px");
    expect(nav("max-height", wide)).toBe("var(--cb-settings-nav-room, none)");
    expect(nav("overflow-y", wide)).toBe("auto");
    // the scroller pads its top by space.1 on these templates: what the stacked row pulls over
    expect(
      decl(
        "templates.css",
        '.cb-template:is([data-template="ListPage"], [data-template="SettingsPage"]) .cb-body-content:has(> .cb-body-frame[data-width="content"])',
        "padding-block-start",
        wide,
      ),
    ).toBe("var(--cb-space-1)");
    // stacked above the content (medium, or a frame too narrow) it is a sticky sideways row on
    // the page ground, as on phones but at the desktop sizes
    for (const stacked of ["not all and (min-width: 841px)", "cb-body (max-width: 751px)"]) {
      expect(nav("position", stacked)).toBe("sticky");
      // pulled over the scroller's space.1 top padding and stuck at the same place (#1785)
      expect(nav("top", stacked)).toBe("calc(-1 * var(--cb-space-1))");
      expect(nav("margin-top", stacked)).toBe("calc(-1 * var(--cb-space-1))");
      expect(nav("flex-direction", stacked)).toBe("row");
      expect(nav("overflow-x", stacked)).toBe("auto");
      expect(nav("max-height", stacked)).toBe("none");
      expect(nav("background", stacked)).toBe("var(--cb-bg)");
      expect(nav("--cb-nav-fade", stacked)).toBe('""');
      expect(decl("templates.css", ".cb-settings-nav-group", "display", stacked)).toBe("none");
      expect(decl("templates.css", ".cb-settings-nav-item", "white-space", stacked)).toBe("nowrap");
    }
  });

  it("keeps the sticky section row opaque over scrolling content at both faded edges", () => {
    const rules = parseCss(css("templates.css")).filter((r) =>
      r.selector.startsWith(".cb-settings-nav["),
    );
    for (const { decls } of rules) {
      expect(decls["mask-image"] ?? decls["-webkit-mask-image"]).toBeUndefined();
    }
    for (const edge of ['[data-fade-start="true"]::before', '[data-fade-end="true"]::after']) {
      const hint = rules.filter((r) => r.selector.includes(`.cb-settings-nav${edge}`));
      expect(hint.some((r) => r.decls.content === "var(--cb-nav-fade, none)")).toBe(true);
      expect(hint.some((r) => r.decls.position === "sticky")).toBe(true);
      expect(hint.some((r) => r.decls["pointer-events"] === "none")).toBe(true);
      expect(hint.some((r) => r.decls.background?.includes("var(--cb-bg)"))).toBe(true);
    }
  });

  it("DetailPage: the tabs scroll sideways at every width, the band is a column", () => {
    expect(decl("display.css", ".cb-tabs", "overflow-x")).toBe("auto");
    expect(decl("templates.css", ".cb-detail-band", "flex-direction")).toBe("column");
  });

  it("OverviewPage: StatCards are 2 x 2 on compact, one row otherwise", () => {
    expect(
      decl(
        "shell.css",
        ".cb-stat-cards",
        "grid-template-columns",
        "not all and (min-width: 600px)",
      ),
    ).toBe("repeat(2, minmax(0, 1fr))");
  });

  it("ScheduleCalendar: the week grid needs a 580 frame (a container query), else the agenda", () => {
    expect(css("schedule-calendar.css")).toMatch(
      /\.cb-scal \{[^}]*container: cb-scal \/ inline-size;/,
    );
    const at = "cb-scal (max-width: 579px)";
    expect(decl("schedule-calendar.css", ".cb-scal-grid", "display", at)).toBe("none");
    expect(decl("schedule-calendar.css", ".cb-scal-agenda", "display", at)).toBe("flex");
  });

  it("TracePage: on compact the waterfall is the page and an open span is its own screen", () => {
    const at = "not all and (min-width: 600px)";
    expect(
      decl(
        "templates.css",
        '.cb-trace[data-open="true"] > .cb-trace-waterfall, .cb-trace[data-open="false"] > .cb-trace-detail',
        "display",
        at,
      ),
    ).toBe("none");
  });

  // Compact is the complement of min-width 600 (the zoom band between 599 and 600 included).
  it("the wizard's step count and the band skeleton's column read compact as not min-width 600", () => {
    const at = "not all and (min-width: 600px)";
    expect(decl("templates.css", ".cb-steps-count", "display", at)).toBe("block");
    expect(decl("templates.css", ".cb-detail-band-skeleton", "flex-direction", at)).toBe("column");
  });
});

describe("SetupPage on compact", () => {
  it("the steps page shows only on compact while open; the setup home hides behind it", () => {
    const at = "not all and (min-width: 600px)";
    expect(decl("templates.css", ".cb-setup-steps-page", "display")).toBe("none");
    expect(decl("templates.css", '.cb-setup-steps-page[data-open="true"]', "display", at)).toBe(
      "block",
    );
    expect(decl("templates.css", '.cb-setup-body[data-steps-open="true"]', "display", at)).toBe(
      "none",
    );
  });
});
