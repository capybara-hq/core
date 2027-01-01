import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, type Page } from "@playwright/test";
// Playwright loads TS without the @capybara-hq/source condition, so the pure parser is imported by
// path (as reference/render.spec.ts does with the fixtures).
import {
  missingStates,
  parseSizeTables,
  parseStateLists,
  partSelector,
  resolveToken,
} from "../../../packages/design/src/reference/index";
import { ACCEPTED } from "./accepted";
import { blockIds, openReference, THEMES, type Theme } from "./reference-page";
import { test } from "./test";

/**
 * Measuring and state coverage (design spec §9.3, §9.4): every accepted component's
 * `/dev/ui/reference/<component>` blocks against the spec's size tables, in both themes. Sizes
 * within ±1px; colors equal to the token, compared as the browser computes both.
 */
const ORIGIN = `http://localhost:${process.env.CAPYBARA_VISUAL_PORT ?? "3100"}`;
const root = resolve(import.meta.dirname, "../../..");
const spec = readFileSync(resolve(root, "docs/design/spec.md"), "utf8");
const tokens = JSON.parse(
  readFileSync(resolve(root, "docs/design/tokens.json"), "utf8"),
) as unknown;
const tables = parseSizeTables(spec);
const lists = parseStateLists(spec);

// `fill` and `stroke` paint SVG marks (charts): colors too, not lengths.
const COLOR_PROPS = /(^|-)color$|^(fill|stroke)$/;

// Completeness (A plan Task 12, B plan Task 22): every component with a state list in the design
// spec has passed side-by-side acceptance (UI refresh B's components included).
test("every component with a state list is accepted", () => {
  const listed = lists.map((l) => l.component);
  expect(listed.length).toBeGreaterThan(0);
  expect([...ACCEPTED].sort()).toEqual([...listed].sort());
});

test("the reference route answers", async ({ page }) => {
  const res = await openReference(page, "page-header", "dark", ORIGIN);
  expect(res.status()).toBe(200);
});

/** The phone window a `narrow` state is drawn and measured in (spec §9.3); others at 1440. */
const NARROW = "narrow";
/** `narrow` and the `narrow-<x>` states (page-header `narrow-loading`) are phone-window states. */
// `compact` states (the size class's own forms, mobile layout spec §3) are phone-window states too.
const isNarrow = (state: string) =>
  state === NARROW || state.startsWith(`${NARROW}-`) || state.startsWith("compact");
const PHONE = { width: 390, height: 844 };

type Row = (typeof tables)[number]["rows"][number];

/** Measures `rows` against the open reference page; returns one message per failing row. */
async function measure(page: Page, component: string, rows: Row[], theme: Theme) {
  const failures: string[] = [];
  const touch = await page.evaluate(
    () =>
      matchMedia("(pointer: coarse), (any-pointer: coarse) and (not (any-pointer: fine))").matches,
  );
  for (const r of rows) {
    const expected = resolveToken(tokens, r.value, theme, touch);
    const got = await page.evaluate(
      ({ block, selector, property, expected, isColor }) => {
        const b = document.querySelector(`[data-ref-block="${block}"]`);
        if (!b) return { error: `no block ${block}` };
        const el = selector === ":scope" ? b : b.querySelector(selector);
        if (!el) return { error: `no element ${selector}` };
        const cs = getComputedStyle(el);
        if (isColor) {
          const probe = document.createElement("span");
          probe.style.color = String(expected);
          b.append(probe);
          const want = getComputedStyle(probe).color;
          probe.remove();
          return { actual: cs.getPropertyValue(property), want };
        }
        if (property === "width" || property === "height") {
          const box = el.getBoundingClientRect();
          return { actual: String(property === "width" ? box.width : box.height) };
        }
        return { actual: cs.getPropertyValue(property) };
      },
      {
        block: `${component}-${r.state}`,
        selector: partSelector(r.part),
        property: r.property,
        expected,
        isColor: COLOR_PROPS.test(r.property),
      },
    );
    const where = `${component}-${r.state} ${r.part} ${r.property} (spec.md:${r.line})`;
    if ("error" in got) {
      failures.push(`${where}: ${got.error}`);
    } else if (COLOR_PROPS.test(r.property)) {
      if (got.actual !== got.want) {
        failures.push(`${where}: expected ${r.value} = ${got.want}, got ${got.actual}`);
      }
    } else {
      const actual = Number.parseFloat(got.actual ?? "");
      if (!(Math.abs(actual - Number(expected)) <= 1)) {
        failures.push(`${where}: expected ${r.value} = ${expected}px, got ${got.actual}`);
      }
    }
  }
  return failures;
}

for (const theme of THEMES) {
  test.describe(theme, () => {
    for (const component of ACCEPTED) {
      test(component, async ({ page }) => {
        await openReference(page, component, theme, ORIGIN);
        expect(missingStates(lists, await blockIds(page), [component])).toEqual([]);
        const rows = tables.find((t) => t.component === component)?.rows ?? [];
        // An accepted component without a size table would measure nothing and pass silently.
        expect(
          rows.length,
          `${component} has no size table in docs/design/spec.md`,
        ).toBeGreaterThan(0);
        const failures = await measure(
          page,
          component,
          rows.filter((r) => !isNarrow(r.state)),
          theme,
        );
        // The phone rules are media queries below 640: a `narrow` state is measured in a phone
        // window (its block is 390 wide).
        const narrow = rows.filter((r) => isNarrow(r.state));
        if (narrow.length > 0) {
          await page.setViewportSize(PHONE);
          await openReference(page, component, theme, ORIGIN);
          failures.push(...(await measure(page, component, narrow, theme)));
        }
        expect(failures).toEqual([]);
      });
    }
  });
}

// The input focus halo (design spec §2.5, §6.2): `box-shadow: 0 0 0 3px focus-ring`. A size table
// row holds one length or color, so the compound shadow is compared here, as the browser
// computes both.
for (const theme of THEMES) {
  test(`input focus halo (${theme})`, async ({ page }) => {
    await openReference(page, "input", theme, ORIGIN);
    const ring = resolveToken(tokens, "color.focus-ring", theme);
    const got = await page.evaluate((ring) => {
      const block = document.querySelector('[data-ref-block="input-focus"]');
      const el = block?.querySelector('[data-part="input"]');
      if (!block || !el) return { error: "no input-focus block or input part" };
      const probe = document.createElement("span");
      probe.style.boxShadow = `0 0 0 3px ${ring}`;
      block.append(probe);
      const want = getComputedStyle(probe).boxShadow;
      probe.remove();
      return { actual: getComputedStyle(el).boxShadow, want };
    }, String(ring));
    expect("error" in got ? got.error : got.actual).toBe("want" in got ? got.want : "");
  });
}

// A one-line item row (spec §6.33: a title line and its actions, nothing under it) is as tall as
// its padding and its head: the plain row's row.roomy minimum once added space under the head only
// (#1771), so its space above and below the head are compared here.
for (const theme of THEMES) {
  test(`item-list one-line row: equal space above and below its head (${theme})`, async ({
    page,
  }) => {
    await openReference(page, "item-list", theme, ORIGIN);
    const got = await page.evaluate(() => {
      const row = document.querySelector(
        '[data-ref-block="item-list-one-line"] [data-part="item-list-row"]',
      );
      const head = row?.querySelector('[data-part="item-list-head"]');
      if (!row || !head) return { error: "no item-list-one-line row or head" };
      const r = row.getBoundingClientRect();
      const h = head.getBoundingClientRect();
      return { above: h.top - r.top, below: r.bottom - h.bottom };
    });
    if ("error" in got) throw new Error(got.error);
    expect(Math.abs(got.above - got.below)).toBeLessThanOrEqual(1);
  });
}

test("the device nameplate ellipsizes long names inside the band", async ({ page }) => {
  await openReference(page, "device-nameplate", "light", ORIGIN);
  const block = page.locator('[data-ref-block="device-nameplate-cloud"]');
  // The catalog's 640px reference block stands in for the device page's content column.
  await block.evaluate((el) => {
    el.style.maxWidth = "calc(100vw - 32px)";
    const name = el.querySelector('[data-part="device-nameplate-name"]');
    if (!name) throw new Error("Missing device name");
    name.textContent = "Workstation · Build verification 设备一号 · integration-runner-long-name";
  });
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    const metrics = await block.evaluate((el) => {
      const name = el.querySelector('[data-part="device-nameplate-name"]');
      const plate = el.querySelector('[data-part="device-nameplate"]');
      const figures = el.querySelector('[data-part="device-nameplate-figures"]');
      if (!name || !plate || !figures) throw new Error("Incomplete device nameplate");
      const edge = figures.getBoundingClientRect();
      const bounds = name.getBoundingClientRect();
      return {
        right: bounds.right,
        edge: { left: edge.left, right: edge.right },
        overflow: plate.scrollWidth - plate.clientWidth,
        clipped: name.scrollWidth > name.clientWidth,
        treatment: getComputedStyle(name).textOverflow,
      };
    });
    expect
      .soft(metrics.right, String(width))
      .toBeLessThanOrEqual(width === 1440 ? metrics.edge.left : metrics.edge.right);
    expect.soft(metrics.overflow, String(width)).toBe(0);
    expect.soft(metrics.clipped, String(width)).toBe(true);
    expect.soft(metrics.treatment, String(width)).toBe("ellipsis");
  }
});
