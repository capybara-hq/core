import { expect, test } from "@playwright/test";
import { openInteractive } from "./reference-page";

test("context preview stays passive, activation opens details and Escape restores focus", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 780 });
  await openInteractive(page, "/dev/ui/reference/composer");
  const block = page.locator('[data-ref-block="composer-context-meter"]');
  const trigger = block.getByRole("button", { name: /43%/ });
  const details = page.locator('[data-part="composer-usage-details"]');
  await expect(trigger).toHaveCount(1);
  await trigger.hover();
  await expect(page.getByRole("tooltip").filter({ hasText: "43%" })).toBeVisible();
  await expect(details).toHaveCount(0);
  await trigger.click();
  await expect(details).toBeVisible();
  await expect(details.getByRole("meter")).toHaveCount(2);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(details).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(details).toBeVisible();
  await details.getByRole("button").click();
  await expect(details).toHaveCount(0);
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`forced ${colorScheme} preserves context and account meter contrast`, async ({ page }) => {
    await page.emulateMedia({ forcedColors: "active", colorScheme });
    await openInteractive(page, "/dev/ui/reference/composer");
    const trigger = page
      .locator('[data-ref-block="composer-context-meter"]')
      .getByRole("button", { name: /43%/ });
    const track = trigger.locator(".cb-context-meter-track");
    const arc = trigger.locator(".cb-context-meter-arc");
    const ink = await trigger.evaluate((el) => getComputedStyle(el).color);
    await expect.soft(track).toHaveCSS("stroke", ink);
    await expect.soft(arc).toHaveCSS("stroke", ink);
    const width = (el: Element) => Number.parseFloat(getComputedStyle(el).strokeWidth);
    expect.soft(await arc.evaluate(width)).toBeGreaterThan(await track.evaluate(width));
    await trigger.click();
    const bars = page.locator('[data-part="composer-usage-details"]').getByRole("meter");
    await expect(bars).toHaveCount(2);
    for (const meter of await bars.all()) {
      const fill = await meter
        .locator("span")
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      await expect.soft(meter).not.toHaveCSS("background-color", fill);
    }
  });
}
