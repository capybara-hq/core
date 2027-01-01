import { expect, type Locator, type Page } from "@playwright/test";
import { openInteractive, THEMES, type Theme } from "./reference-page";
import { test } from "./test";

/**
 * The composer menu's lead column and active row, and the in-box Callout's line (spec §6.16.30,
 * §6.19), measured in the browser on the `/dev/ui/reference` blocks: every row's lead is one
 * space.7 (32) column at one x with its content inside it, so the names start at one x; the active
 * row's connector mark keeps a ground that differs from the row's in both themes; an in-box
 * Callout's sentence is centred on its button.
 */
async function open(page: Page, baseURL: string | undefined, component: string, theme: Theme) {
  if (!baseURL) throw new Error("no baseURL");
  await page.context().addCookies([{ name: "cb-theme", value: theme, url: baseURL }]);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openInteractive(page, `/dev/ui/reference/${component}`);
}

async function box(l: Locator) {
  const b = await l.boundingBox();
  if (!b) throw new Error("no box");
  return { left: b.x, top: b.y, right: b.x + b.width, bottom: b.y + b.height, width: b.width };
}

test("1280: every lead of the @ first level shares one 32 column and the names one x", async ({
  page,
  baseURL,
}) => {
  await open(page, baseURL, "composer-menu", "light");
  const block = page.locator('[data-ref-block="composer-menu-at-connectors"]');
  const rows = block.locator('[data-part="composer-menu-item"]');
  const count = await rows.count();
  // connectors, a file, a conversation
  expect(count).toBeGreaterThanOrEqual(5);
  const first = await box(rows.first().locator('[data-part="composer-menu-lead"]'));
  const firstName = await box(rows.first().locator(".cb-cmm-body"));
  for (let i = 0; i < count; i++) {
    const row = rows.nth(i);
    const lead = await box(row.locator('[data-part="composer-menu-lead"]'));
    expect(lead.width).toBeCloseTo(32, 0);
    expect(lead.left).toBeCloseTo(first.left, 0);
    const name = await box(row.locator(".cb-cmm-body"));
    expect(name.left).toBeCloseTo(firstName.left, 0);
    // the lead's content (mark, type badge, icon) stays inside its column
    const content = await box(row.locator('[data-part="composer-menu-lead"] > *').first());
    expect(content.left).toBeGreaterThanOrEqual(lead.left - 0.5);
    expect(content.right).toBeLessThanOrEqual(lead.right + 0.5);
  }
  // the file row's type badge is among them
  await expect(
    block.locator('[data-part="composer-menu-lead"] [data-part="type-badge"]'),
  ).toHaveCount(1);
});

for (const theme of THEMES) {
  test(`1280 ${theme}: the active row's connector mark keeps a ground of its own`, async ({
    page,
    baseURL,
  }) => {
    await open(page, baseURL, "composer-menu", theme);
    for (const id of ["composer-menu-at-connectors", "composer-menu-at-resources"]) {
      const row = page
        .locator(`[data-ref-block="${id}"] [data-part="composer-menu-item"][aria-selected="true"]`)
        .first();
      const [rowGround, markGround] = await row.evaluate((el) => {
        const mark = el.querySelector('[data-part="object-mark"]');
        if (!mark) throw new Error("no mark on the active row");
        // the colour the mark draws over the row: compare the composited pixels' inputs
        return [getComputedStyle(el).backgroundColor, getComputedStyle(mark).backgroundColor];
      });
      expect(markGround, id).not.toBe(rowGround);
      expect(markGround, id).not.toBe("rgba(0, 0, 0, 0)");
    }
  });
}

test("1280: an in-box Callout's sentence is centred on its button", async ({ page, baseURL }) => {
  await open(page, baseURL, "callout", "light");
  const callout = page.locator('[data-ref-block="callout-in-box"] [data-part="callout"]');
  const button = await box(callout.getByRole("button"));
  // the first line box: the text's content box top plus one line-height
  const line = await callout.locator('[data-part="callout-text"]').evaluate((el) => {
    const s = getComputedStyle(el);
    const top = el.getBoundingClientRect().top + Number.parseFloat(s.paddingTop);
    return { top, bottom: top + Number.parseFloat(s.lineHeight) };
  });
  const icon = await box(callout.locator("svg").first());
  const buttonMid = (button.top + button.bottom) / 2;
  expect((line.top + line.bottom) / 2).toBeCloseTo(buttonMid, 0);
  expect((icon.top + icon.bottom) / 2).toBeCloseTo(buttonMid, 0);
});
