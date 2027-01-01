import { expect } from "@playwright/test";
import { openReference, THEMES } from "./reference-page";
import { test } from "./test";

test.use({ deviceScaleFactor: 2 });

for (const [compact, expanded] of [
  ["callout-compact", "callout-warn"],
  ["callout-compact-in-box", "callout-in-box"],
]) {
  test(`${compact} gives the message its own line`, async ({ page, baseURL }) => {
    const origin = baseURL ?? "http://localhost:3100";
    await page.setViewportSize({ width: 390, height: 844 });
    await openReference(page, "callout", "dark", origin);
    const block = page.locator(`[data-ref-block="${compact}"]`);
    const geometry = await block.evaluate((node) => {
      const rect = (part: string) =>
        node.querySelector(`[data-part="${part}"]`)?.getBoundingClientRect();
      const text = rect("callout-text");
      const actions = rect("callout-actions");
      return {
        textStart: text?.left,
        textBottom: text?.bottom,
        actionsStart: actions?.left,
        actionsTop: actions?.top,
      };
    });
    expect(geometry.actionsStart).toBe(geometry.textStart);
    expect(geometry.actionsTop).toBeGreaterThan(geometry.textBottom ?? 0);

    await page.setViewportSize({ width: 768, height: 844 });
    await openReference(page, "callout", "dark", origin);
    const expandedBlock = page.locator(`[data-ref-block="${expanded}"]`);
    const button = await expandedBlock.getByRole("button").boundingBox();
    const text = await expandedBlock.locator('[data-part="callout-text"]').boundingBox();
    expect(button?.x).toBeGreaterThan(text?.x ?? 0);
    expect(button?.y).toBeLessThan((text?.y ?? 0) + (text?.height ?? 0));
  });

  for (const theme of THEMES) {
    test(`${compact} appearance (${theme})`, async ({ page, baseURL }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await openReference(page, "callout", theme, baseURL ?? "http://localhost:3100");
      await expect(page.locator(`[data-ref-block="${compact}"]`)).toHaveScreenshot(
        `${compact}-${theme}.png`,
        { scale: "device" },
      );
    });
  }
}
