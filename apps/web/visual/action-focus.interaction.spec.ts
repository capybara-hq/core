import { expect, type Locator, type Page } from "@playwright/test";
import { openInteractive } from "./reference-page";
import { test } from "./test";

// CSS viewports left by 200% zoom on short windows. The whole template scrolls
// on compact, but the body alone scrolls at medium width.
for (const { route, width, height, selector } of [
  { route: "form", width: 400, height: 276, selector: ".cb-slider" },
  { route: "settings", width: 400, height: 276, selector: ".cb-select" },
  { route: "form", width: 640, height: 356, selector: "textarea" },
  { route: "settings", width: 640, height: 356, selector: ".cb-select" },
  { route: "form", width: 1280, height: 713, selector: 'input[type="checkbox"]:enabled' },
]) {
  test(`${route} keeps keyboard focus clear of the action row at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openInteractive(page, `/dev/ui/templates/${route}`);
    const body = page.locator(".cb-body-content");
    const field = body.locator(selector).first();
    const frame = page.locator(".cb-template");
    const actions = frame.locator(".cb-actionrow");
    await expect(actions).toBeVisible();
    await tabTo(page, field);
    const clearance = () => focusClearance(field);
    await expect.poll(clearance).toBeGreaterThanOrEqual(4);
    if (route === "settings") {
      // Simulate action text wrapping while focus stays on the combobox.
      await actions.evaluate((row) => {
        row.style.minHeight = `${row.getBoundingClientRect().height + 32}px`;
      });
      await expect.poll(clearance).toBeGreaterThanOrEqual(4);
      await actions.evaluate((row) => row.style.removeProperty("min-height"));
    }
    await page.keyboard.press("Tab");
    // Leave the previous field behind the sticky settings rail before tabbing back.
    if (route === "settings") {
      await field.evaluate((el, narrow) => {
        const target = el.closest(narrow ? ".cb-template" : ".cb-body-content");
        const nav = target?.querySelector(".cb-settings-nav");
        if (!target || !nav) throw new Error("Missing settings navigation");
        target.scrollTop += el.getBoundingClientRect().top - nav.getBoundingClientRect().top;
      }, width === 400);
    }
    await page.keyboard.press("Shift+Tab");
    await expect(field).toBeFocused();
    await expect.poll(clearance).toBeGreaterThanOrEqual(4);
  });
}

async function tabTo(page: Page, field: Locator) {
  for (let i = 0; i < 24; i++) {
    await page.keyboard.press("Tab");
    if (await field.evaluate((el) => document.activeElement === el)) break;
  }
  await expect(field).toBeFocused();
}
function focusClearance(field: Locator) {
  return field.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const frame = el.closest(".cb-template");
    const nav = frame?.querySelector(".cb-settings-nav");
    const actions = frame?.querySelector(".cb-actionrow");
    const body = el.closest(".cb-body-content");
    if (!frame || !actions || !body) throw new Error("Missing template bounds");
    const top = Math.max(
      frame.getBoundingClientRect().top,
      body.getBoundingClientRect().top,
      nav?.getBoundingClientRect().bottom ?? 0,
    );
    const bottom = Math.min(
      actions.getBoundingClientRect().top,
      body.getBoundingClientRect().bottom,
    );
    return Math.min(rect.top - top, bottom - rect.bottom);
  });
}
for (const [route, selector] of [
  ["settings", '[role="switch"]'],
  ["wizard", 'input[type="password"]'],
] as const) {
  test(`${route} tracks keyboard focus across the compact breakpoint`, async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 356 });
    await openInteractive(page, `/dev/ui/templates/${route}`);
    const field = page.locator(".cb-body-content").locator(selector).first();
    await tabTo(page, field);
    for (const width of [400, 640]) {
      await page.setViewportSize({ width, height: 356 });
      await expect(field).toBeFocused();
      await expect.poll(() => focusClearance(field)).toBeGreaterThanOrEqual(4);
      // Leave room for the current ring, then simulate wrapped actions.
      await field.evaluate((el, narrow) => {
        const scroller = el.closest(narrow ? ".cb-template" : ".cb-body-content");
        const row = el.closest(".cb-template")?.querySelector<HTMLElement>(".cb-actionrow");
        if (!row || !scroller) throw new Error("Missing template bounds");
        scroller.scrollTop +=
          el.getBoundingClientRect().bottom - row.getBoundingClientRect().top + 8;
        row.style.minHeight = `${row.getBoundingClientRect().height + 32}px`;
      }, width === 400);
      await expect.poll(() => focusClearance(field)).toBeGreaterThanOrEqual(4);
      await expect(field).toBeFocused();
      await page.locator(".cb-actionrow").evaluate((row) => row.style.removeProperty("min-height"));
    }
  });
}
