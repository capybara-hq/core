import { expect, type Locator } from "@playwright/test";
import { openInteractive } from "./reference-page";
import { test } from "./test";

const filters = '[data-part="list-filters"]';
const toolbar = '[data-part="table-toolbar"]';

/** The halo belongs to the field wrapper, while a button draws its own halo or outline. */
async function expectFocusRingToFit(control: Locator) {
  await expect(control).toBeFocused();
  await expect
    .poll(() =>
      control.evaluate((el) => {
        const ring = el.closest(".cb-input") ?? el;
        const style = getComputedStyle(ring);
        const halo = /0px 0px 0px 3px/.test(style.boxShadow) ? 3 : 0;
        const outline =
          style.outlineStyle === "none"
            ? 0
            : Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset);
        const extent = Math.max(halo, outline);
        if (extent === 0) return ["The focus ring is missing"];

        const rect = ring.getBoundingClientRect();
        const clips: string[] = [];
        for (let parent = ring.parentElement; parent; parent = parent.parentElement) {
          const { overflowX, overflowY } = getComputedStyle(parent);
          const { left, top } = parent.getBoundingClientRect();
          const x = left + parent.clientLeft;
          const y = top + parent.clientTop;
          if (
            overflowX !== "visible" &&
            (rect.left - extent < x || rect.right + extent > x + parent.clientWidth)
          ) {
            clips.push(`${parent.className} clips the sides`);
          }
          if (
            overflowY !== "visible" &&
            (rect.top - extent < y || rect.bottom + extent > y + parent.clientHeight)
          ) {
            clips.push(`${parent.className} clips the top or bottom`);
          }
        }
        return clips;
      }),
    )
    .toEqual([]);
}

test("platform audit also opens without a filter from the catalog", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/admin/audit") requests.push(request.url());
  });
  await openInteractive(page, "/dev/ui/pages/platform-audit");
  await expect(page.getByRole("table").first()).toBeVisible();
  await expect(page.locator(filters).getByRole("searchbox")).toBeVisible();
  expect(requests).toEqual([]);
});

for (const width of [600, 1280]) {
  test(`audit search and keyboard focus rings fit at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openInteractive(page, "/dev/ui/pages/platform-audit?actor=a1");

    const row = page.locator(filters);
    const search = row.getByRole("searchbox");
    await search.click();
    await expectFocusRingToFit(search);

    const firstSelect = row.getByRole("combobox").first();
    await page.keyboard.press("Tab");
    await expectFocusRingToFit(firstSelect);

    if (width === 1280) {
      await page.evaluate(() => document.fonts.ready);
      const box = await row.boundingBox();
      if (!box) throw new Error("Filter row is missing");
      await expect(page).toHaveScreenshot("audit-filter-focus.png", {
        clip: { x: box.x - 4, y: box.y - 4, width: box.width + 8, height: box.height + 8 },
      });
    }
  });
}

for (const [route, selector] of [
  ["pages/org-audit", filters],
  ["pages/org-members", filters],
  ["pages/org-trajectories", filters],
  ["pages/platform-orgs", filters],
  ["table", toolbar],
] as const) {
  test(`filter and toolbar focus rings fit on ${route}`, async ({ page }) => {
    await openInteractive(page, `/dev/ui/${route}`);
    const controls = page.locator(selector).locator("input, button, a[href]");
    expect(await controls.count()).toBeGreaterThan(0);
    // Start keyboard modality before focusing each control, including buttons.
    await page.keyboard.press("Tab");
    for (const control of await controls.all()) {
      await control.focus();
      await expectFocusRingToFit(control);
    }
  });
}

for (const route of ["platform-audit", "org-audit"]) {
  test(`the compact Filter button has room for its outline on ${route}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const query = route === "platform-audit" ? "?actor=a1" : "";
    await openInteractive(page, `/dev/ui/pages/${route}${query}`);
    await page.keyboard.press("Tab");
    const button = page.locator('[data-part="body-filter-tools"]').getByRole("button");
    await button.focus();
    await expectFocusRingToFit(button);
  });
}
