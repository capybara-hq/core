import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { css, parseCss } from "./css-rules";

/**
 * The sidebar's conversation section layout (spec §6.13): jsdom lays nothing out, so these read
 * the stylesheet's rules.
 */
const sidebar = readFileSync(resolve(import.meta.dirname, "../src/styles/sidebar.css"), "utf8");
const templates = readFileSync(resolve(import.meta.dirname, "../src/styles/templates.css"), "utf8");

/** The declarations of the top-level rules in `css` (the sidebar's) whose selector list has `sel`, joined. */
function decls(sel: string, css = sidebar): string {
  const out: string[] = [];
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (m[1] ?? "").split(",").map((s) => s.trim().replace(/\s+/g, " "));
    if (selectors.includes(sel)) out.push(m[2] ?? "");
  }
  return out.join("\n");
}

describe("the conversation section", () => {
  it("lets short device names and paths give unused space back to the directory", () => {
    expect(decls(".cb-sidebar-folder")).toContain("display: flex;");
    const device = decls(".cb-sidebar-folder > :first-child");
    const path = decls(".cb-sidebar-directory > :last-child:not(:only-child)");
    expect(device).toContain("flex: 1 0 28%;");
    expect(path).toContain("flex: 1 0 40%;");
    for (const part of [device, path]) expect(part).toContain("max-width: max-content;");
    expect(decls(".cb-sidebar-folder span")).toContain("text-overflow: ellipsis;");
  });

  it("scrolls in a box that runs to the sidebar's edges, so its scrollbar sits on the border; the rows keep their inset", () => {
    const convs = decls(".cb-sidebar-convs");
    expect(convs).toContain("overflow-y: auto;");
    // out over the sidebar's own space.2 side padding, and the same padding back inside
    expect(convs).toContain("margin: 0 calc(-1 * var(--cb-space-2));");
    expect(convs).toContain("padding: var(--cb-space-2) var(--cb-space-2) 0;");
    // the divider above it stays inset like the account row's
    expect(convs).toMatch(/border-image: linear-gradient\(/);
    const sidebarRule = decls(".cb-sidebar");
    expect(sidebarRule).toContain(
      "padding: var(--cb-space-3) var(--cb-space-2) var(--cb-space-2);",
    );
  });

  it("one vertical rhythm: the head, the filter, each location group and 已归档 are space.1 apart", () => {
    expect(decls(".cb-sidebar-convs")).toContain("gap: var(--cb-space-1);");
    // the groups sit in the list's own column, at the section's gap, never a larger one
    expect(decls(".cb-sidebar-convs-body")).toContain("gap: var(--cb-space-1);");
    expect(decls(".cb-sidebar-group + .cb-sidebar-group")).toBe("");
    expect(decls(".cb-sidebar-group")).not.toMatch(/margin/);
  });

  it("uses one icon slot and reveals create on hover or keyboard focus for a mouse", () => {
    expect(decls(".cb-sidebar-group-icon")).toContain("display: inline-grid;");
    expect(decls(".cb-sidebar-group-icon > .cb-icon")).toContain("grid-area: 1 / 1;");
    expect(sidebar).toContain("@media (hover: hover) and (pointer: fine)");
    expect(sidebar).toContain(".cb-sidebar-group-head:is(:hover, :focus-within) > .cb-icon-btn");
  });

  it("reserves the unread dot beside truncated titles and distinguishes idle from running", () => {
    expect(decls(".cb-sidebar-unread")).toContain("min-width: 0;");
    expect(decls(".cb-sidebar-unread-dot")).toContain("flex: none;");
    expect(decls(".cb-sidebar-dot[data-observation]")).toContain("width: var(--cb-space-2);");
    expect(decls('.cb-sidebar-dot[data-activity="idle"]')).toContain(
      "border: 2px solid var(--cb-ok);",
    );
    expect(decls('.cb-sidebar-dot[data-activity="running"]')).toContain(
      "background: var(--cb-ok);",
    );
  });

  it("keeps the count and agent visible while long names truncate", () => {
    expect(decls(".cb-sidebar-label")).toContain("text-overflow: ellipsis;");
    expect(decls(".cb-sidebar-group-toggle")).toContain("min-width: 0;");
    expect(decls(".cb-sidebar-count")).toContain("flex: none;");
    expect(decls(".cb-sidebar-agent")).toContain("flex: none;");
    expect(decls(".cb-sidebar-agent .cb-sidebar-dot")).toContain("position: absolute;");
    expect(decls(".cb-sidebar-agent .cb-sidebar-stopped")).toContain("position: absolute;");
  });

  it("shares the same row space between time and actions on hover, focus and menu open", () => {
    expect(decls(".cb-sidebar-row-menu > *")).toContain("grid-area: 1 / 1;");
    // Pending labels replace time, so their menu stays discoverable without hover.
    expect(decls(".cb-sidebar-row-menu .cb-icon")).not.toContain("visibility: hidden;");
    expect(decls(".cb-sidebar-row-menu:has(.cb-sidebar-time) .cb-icon")).toContain(
      "visibility: hidden;",
    );
    expect(decls(".cb-sidebar-action")).toContain("flex: none;");
    expect(sidebar).toContain(".cb-sidebar-row:is(:hover, :focus-within) .cb-sidebar-time");
    expect(decls('.cb-sidebar-row-menu[data-state="open"] .cb-icon')).toContain(
      "visibility: visible;",
    );
    expect(decls('.cb-sidebar-row-menu[data-state="open"] .cb-sidebar-time')).toContain(
      "visibility: hidden;",
    );
    expect(decls(".cb-sidebar-row .cb-sidebar-row-menu")).toContain("min-width: 44px;");
  });

  it("the empty list states draw the panel empty state, centered, space.8 above and below", () => {
    // one rule for empty, archived empty and no match: no special case for a filter
    expect(sidebar.replace(/\/\*[\s\S]*?\*\//g, "")).not.toMatch(/\.cb-sidebar-empty\[data-state/);
    expect(decls(".cb-sidebar-empty")).not.toMatch(/padding/);
    const panel = decls('.cb-empty-state[data-size="panel"]', templates);
    expect(panel).toContain("padding: var(--cb-space-8) var(--cb-space-2);");
    // centered like the page style (the base rule), never the compact left alignment
    expect(panel).not.toMatch(/align-items|text-align/);
  });
});

describe("the sidebar on the ground (layered shell spec §4)", () => {
  const rules = parseCss(css("sidebar.css"));
  const ruleOf = (sel: string, at: string | null = null) =>
    rules.filter(
      (r) =>
        r.at === at &&
        r.selector
          .split(",")
          .map((s) => s.trim())
          .includes(sel),
    );
  const declsOf = (sel: string, at: string | null = null) =>
    Object.assign({}, ...ruleOf(sel, at).map((r) => r.decls)) as Record<string, string>;
  const WIDE = "(min-width: 600px)";

  it("aligns the desktop list and keeps the menu target larger than its highlight", () => {
    const mouse = "(pointer: fine)";
    for (const row of [".cb-sidebar-group-head", ".cb-sidebar-row", ".cb-sidebar-more"]) {
      expect(declsOf(row, mouse).height).toBe("34px");
    }
    expect(declsOf(".cb-sidebar-row-menu")).toMatchObject({
      "min-width": "var(--cb-row-default)",
      height: "var(--cb-control-default)",
    });
    expect(declsOf(".cb-sidebar-row-menu", mouse).position).toBe("relative");
    expect(declsOf(".cb-sidebar-row-menu .cb-icon", mouse)).toMatchObject({
      position: "absolute",
      "grid-area": "auto",
      "inset-inline-end": "0",
      width: "var(--cb-control-dense)",
      height: "var(--cb-control-dense)",
      "border-radius": "var(--cb-radius-control-dense)",
    });
    for (const state of [":hover", '[data-state="open"]']) {
      expect(declsOf(`.cb-sidebar-row-menu${state} .cb-icon`, mouse).background).toBe(
        "var(--cb-hover)",
      );
    }
  });

  // check:tokens enforces 4.5:1 for muted on the sidebar in both themes.
  it.each([
    ".cb-sidebar-kbd",
    ".cb-sidebar-section-label",
    ".cb-sidebar-archived",
    ".cb-sidebar-more",
    ".cb-sidebar-step-group-label",
    ".cb-sidebar-nav-group-label",
  ])("%s uses readable secondary text on the sidebar", (selector) => {
    expect(declsOf(selector).color).toBe("var(--cb-muted)");
  });

  it("retains the primary text color on the back action in the archive", () => {
    expect(declsOf('.cb-sidebar-archived[data-part="archived-back"]').color).toBe("var(--cb-ink)");
  });

  it("insets a soft divider above the full footer", () => {
    expect(declsOf('.cb-sidebar[data-mode="full"] .cb-sidebar-foot::before')).toMatchObject({
      height: "1px",
      "inset-inline": "var(--cb-space-2)",
      background: "var(--cb-line-soft)",
    });
  });

  it("compacts the full org switcher without resizing the rail or admin context", () => {
    const org = '.cb-sidebar[data-mode="full"] [data-part="org-switcher"]';
    expect(declsOf(org)).toMatchObject({ height: "34px", "border-radius": "var(--cb-radius-sm)" });
    expect(declsOf(`${org} .cb-sidebar-org-initial`)).toMatchObject({
      width: "var(--cb-space-5)",
      height: "var(--cb-space-5)",
    });
  });

  it("from 600 up the sidebar keeps the ground's colour and draws no end line", () => {
    const wide = declsOf(".cb-sidebar:not([data-variant])", WIDE);
    // its own ground is the shell's colour, so it reads as the ground in a shell and alone
    expect(wide.background).toBeUndefined();
    expect(wide["border-right"]).toBe("0");
    expect(declsOf(".cb-sidebar").background).toBe("var(--cb-sidebar)");
  });

  it("the org switcher draws no frame and no ground; hover paints var(--cb-hover)", () => {
    const base = declsOf(".cb-sidebar-org");
    expect(base.border).toBe("0");
    expect(base.background).toBe("transparent");
    expect(declsOf('.cb-sidebar-org:not([data-static="true"]):hover').background).toBe(
      "var(--cb-hover)",
    );
  });

  it("the admin block's way back is a dense link: control.dense high, pad-dense-x, radius.sm, small, muted", () => {
    const back = declsOf(".cb-sidebar-admin-back");
    expect(back.height).toBe("var(--cb-control-dense)");
    expect(back.padding).toBe("0 var(--cb-pad-dense-x)");
    expect(back["border-radius"]).toBe("var(--cb-radius-sm)");
    expect(back["font-size"]).toBe("var(--cb-type-small-size)");
    expect(back.color).toBe("var(--cb-muted)");
    const hover = declsOf(".cb-sidebar-admin-back:hover");
    expect(hover.background).toBe("var(--cb-hover)");
    expect(hover.color).toBe("var(--cb-ink)");
  });

  it("no rule hides the removed org meta and scope lines (they are not rendered)", () => {
    expect(sidebar).not.toContain(".cb-sidebar-org-meta");
  });
});

describe("the nav on a short window (#1705)", () => {
  it("shrinks and scrolls on its own between the pinned top block and the account row", () => {
    const nav = decls(".cb-sidebar-nav");
    // keeps its height while it fits; the conversations (flex 1 from 0) give up their room first
    expect(nav).toContain("flex: 0 1 auto;");
    expect(nav).toContain("min-height: 0;");
    expect(nav).toContain("overflow-y: auto;");
    // the scroll box runs out over the sidebar's padding and pads back: no layout change
    expect(nav).toContain("margin: calc(-1 * var(--cb-space-2));");
    expect(nav).toContain("padding: var(--cb-space-2);");
    expect(decls(".cb-sidebar-foot")).toContain("flex: none;");
    expect(decls(".cb-sidebar-top")).toContain("flex: none;");
  });

  it("the rail's nav spans the rail's width, so a rail badge stays inside the scroll box", () => {
    const rail = decls('.cb-sidebar[data-mode="rail"] .cb-sidebar-nav');
    expect(rail).toContain("align-self: stretch;");
    expect(rail).toContain("margin-inline: calc(-1 * var(--cb-space-1));");
    expect(rail).toContain("padding-inline: var(--cb-space-1);");
  });
});
