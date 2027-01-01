import { expect, type Locator } from "@playwright/test";
import { openInteractive } from "./reference-page";
import { test } from "./test";

test.use({ locale: "en-US" });

// The compact template and the medium body scroll independently of the browser viewport.
for (const { width, height, scroller } of [
  { width: 400, height: 276, scroller: ".cb-template" },
  { width: 640, height: 356, scroller: ".cb-body-content" },
]) {
  test(`device actions keep their focus rings in view in both directions at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await openInteractive(page, "/dev/ui/pages/device-owner");
    await page.evaluate(() => document.fonts.ready);
    const actions = page.locator(".cb-detail-band-content");
    await page.getByRole("tab", { name: "Overview" }).focus();
    // Walk through the controls so each scroll position comes from the previous focus.
    for (const [key, destination] of [
      ["Tab", "Delete device"],
      ["Shift+Tab", "Enable on server"],
    ] as const) {
      const target = actions.getByRole("button", { name: destination });
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press(key);
        const focused = actions.locator("button:focus");
        if (await focused.count()) {
          await expect.poll(() => clearance(focused, scroller)).toBeGreaterThanOrEqual(4);
        }
        if (await target.evaluate((el) => document.activeElement === el)) break;
      }
      await expect(target).toBeFocused();
    }
  });
}

function clearance(button: Locator, scroller: string) {
  return button.evaluate((el, selector) => {
    const bounds = el.closest(selector)?.getBoundingClientRect();
    if (!bounds) throw new Error("Missing detail page scroller");
    const rect = el.getBoundingClientRect();
    return Math.min(rect.top - bounds.top, bounds.bottom - rect.bottom);
  }, scroller);
}
