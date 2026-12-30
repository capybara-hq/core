import { describe, expect, it } from "vitest";
import { MOBILE_SIZE_QUERY } from "../src/index";
import { css, parseCss } from "./css-rules";

// Rows under the mobile sizes (spec §6.17 ObjectRow, §6.33 ItemList; compact or touch, maintainer
// decision 2026-11-22): 52 high, 56 with a second line, no dividers and no box around the list;
// outside MOBILE_SIZE_QUERY the desktop rules stand.

const touch = parseCss(css("touch.css"));
const templates = parseCss(css("templates.css"));
const under = (rules: ReturnType<typeof parseCss>, at: string | null, selector: string) =>
  rules.find((r) => r.at === at && r.selector === selector)?.decls;

describe("touch rows", () => {
  it("ObjectRow is touch.row high, touch.row.roomy with a second line, with no divider", () => {
    expect(under(touch, MOBILE_SIZE_QUERY, ".cb-object-row")).toMatchObject({
      "min-height": "var(--cb-touch-row)",
      "border-top": "0",
    });
    expect(
      under(touch, MOBILE_SIZE_QUERY, ".cb-object-row:has(.cb-object-desc, .cb-object-meta)"),
    ).toEqual({ "min-height": "var(--cb-touch-row-roomy)" });
  });

  it("the object list loses its card border and ground", () => {
    expect(under(touch, MOBILE_SIZE_QUERY, ".cb-object-list")).toMatchObject({
      border: "0",
      background: "transparent",
    });
  });

  it("ItemList rows follow the same sizes with no divider", () => {
    expect(under(touch, MOBILE_SIZE_QUERY, ".cb-item-list-row")).toMatchObject({
      "min-height": "var(--cb-touch-row)",
      "border-top": "0",
    });
    expect(under(touch, MOBILE_SIZE_QUERY, ".cb-item-list-row:has(.cb-item-list-meta)")).toEqual({
      "min-height": "var(--cb-touch-row-roomy)",
    });
  });

  it("no touch rule leaks out of the touch query for these rows", () => {
    const rows = [".cb-object-row", ".cb-object-list", ".cb-item-list-row"];
    expect(touch.filter((r) => r.at === null && rows.includes(r.selector))).toEqual([]);
  });

  it("the desktop rules are unchanged", () => {
    expect(under(templates, null, ".cb-object-row")).toMatchObject({
      "min-height": "64px",
      "border-top": "1px solid var(--cb-line-soft)",
    });
    expect(under(templates, null, ".cb-object-list")?.border).toBe("1px solid var(--cb-line-card)");
    expect(under(templates, null, ".cb-item-list-row")?.["min-height"]).toBe("var(--cb-row-roomy)");
  });
});

describe("callout layout", () => {
  it("aligns the icon to the first body line in framed callouts without actions", () => {
    expect(
      under(
        templates,
        null,
        '.cb-callout:not([data-framed="false"]):not(:has(> .cb-callout-actions)) > svg',
      ),
    ).toMatchObject({
      "align-self": "flex-start",
      "margin-block-start": "calc((var(--cb-type-body-line) - 16px) / 2)",
    });
  });

  it("enlarges the consent label on touch only and keeps the checkbox square small", () => {
    const label = '.cb-callout[data-tone="warn"] > .cb-callout-text > .cb-stack > .cb-check';
    expect(under(templates, null, label)).toBeUndefined();
    expect(under(templates, MOBILE_SIZE_QUERY, label)).toMatchObject({
      "min-block-size": "var(--cb-touch-hit)",
      "padding-block": "calc((var(--cb-touch-hit) - var(--cb-type-body-line)) / 2)",
    });
    expect(under(parseCss(css("controls.css")), null, ".cb-box")).toMatchObject({
      width: "14px",
      height: "14px",
    });
  });
});

describe("touch checklist links", () => {
  const row = ".cb-tasklist-item:has(> button.cb-tasklist-text)";
  const link = ".cb-tasklist-item > button.cb-tasklist-text";
  const rule = (selector: string) => under(touch, MOBILE_SIZE_QUERY, selector);

  it("uses compact minimums only on linked rows, leaving read-only checklists alone", () => {
    expect(rule(".cb-tasklist:not(:has(.cb-tasklist-text:not(button)))")?.gap).toBe("0");
    expect(rule(row)?.position).toBe("relative");
    expect(rule(link)).toMatchObject({
      "min-height": "36px",
      "line-height": "20px",
      "font-size": "var(--cb-type-small-size)",
    });
    expect(rule(link)).not.toHaveProperty("height");
    expect(rule(".cb-tasklist-item")).toBeUndefined();
    expect(
      touch.filter((r) => r.selector.includes(".cb-tasklist") && r.at !== MOBILE_SIZE_QUERY),
    ).toEqual([]);
  });

  it("extends the link and its focus ring to the glyph without crossing the row", () => {
    expect(rule(link)?.position).toBe("static");
    expect(rule(`${link}::after`)).toMatchObject({ position: "absolute", inset: "0" });
    expect(rule(`${link}:focus-visible::after`)).toMatchObject({
      outline: "2px solid var(--cb-accent)",
      "outline-offset": "-2px",
    });
  });

  it("insets the current step by four pixels on each side vertically", () => {
    const active = `${row}[data-status="in_progress"]`;
    expect(rule(active)).toMatchObject({ "box-shadow": "none", background: "none" });
    expect(rule(`${active}::before`)).toMatchObject({
      inset: "var(--cb-space-1) 0",
      background: "var(--cb-accent-tint)",
    });
  });
});
