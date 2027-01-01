import { expect, type Locator } from "@playwright/test";
import { openInteractive } from "./reference-page";
import { test } from "./test";

async function rect(locator: Locator) {
  return locator.evaluate((node) => node.getBoundingClientRect().toJSON() as DOMRect);
}

for (const hasTouch of [false, true]) {
  test.describe(hasTouch ? "touch" : "mouse", () => {
    test.use({ hasTouch });

    for (const locale of ["en", "zh"]) {
      test(`shared file keeps the name and metadata readable beside Download (${locale})`, async ({
        page,
        baseURL,
      }) => {
        if (!baseURL) throw new Error("The catalog requires a base URL");
        await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
        await openInteractive(page, "/dev/ui/templates/shared-file");
        const bar = page.locator('[data-part="shared-file-bar"]');
        const download = bar.getByRole("button", { name: locale === "zh" ? "下载" : "Download" });
        const name = bar.getByRole("heading");
        const meta = bar.locator('[data-part="shared-file-meta"]');
        await name.evaluate((node) => {
          node.textContent = "quarterly-sales-report-2026.html".repeat(3);
        });
        await meta.evaluate((node) => {
          node.textContent = (node.textContent ?? "").repeat(6);
        });
        await page.evaluate(() => document.fonts.ready);
        for (const width of [320, 390, 599, 600, 1280]) {
          await page.setViewportSize({ width, height: 640 });
          const title = await rect(name);
          const info = await rect(meta);
          const action = await rect(download);
          expect(action.right).toBeLessThan(width);
          expect(info.right).toBeLessThan(action.left);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
          if (width >= 600) {
            expect(title.right).toBeLessThan(info.left);
            expect((await rect(bar)).height).toBe(48);
            expect(action.height).toBe(hasTouch ? 44 : 28);
            continue;
          }
          expect(title.bottom).toBeLessThanOrEqual(info.top);
          expect(title.left).toBe(info.left);
          expect(title.width).toBe(info.width);
          expect(title.left).toBeGreaterThan(
            (await rect(bar.locator('[data-part="type-badge"]'))).right,
          );
          expect(title.width).toBeGreaterThan(100);
          const drag = await rect(bar.locator(".cb-drag-fill"));
          expect(drag.width).toBeGreaterThan(0);
          expect(drag.left).toBeGreaterThanOrEqual(info.right);
          expect(drag.right).toBeLessThanOrEqual(action.left);
          expect(action.height).toBe(28);
          if (hasTouch) {
            expect(
              await download.evaluate((button) => {
                const { x, y, width, height } = button.getBoundingClientRect();
                return [-21.5, 21.5].every((offset) =>
                  button.contains(
                    document.elementFromPoint(x + width / 2, y + height / 2 + offset),
                  ),
                );
              }),
            ).toBe(true);
          }
        }
        await page.setViewportSize({ width: 320, height: 640 });
        await page.keyboard.press("Tab");
        await expect(download).toBeFocused();
      });
    }
  });
}
