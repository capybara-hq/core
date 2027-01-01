import { expect } from "@playwright/test";
import en from "../messages/en.json" with { type: "json" };
import zh from "../messages/zh.json" with { type: "json" };
import { openInteractive } from "./reference-page";
import { test } from "./test";

for (const [locale, messages] of [
  ["en", en],
  ["zh", zh],
] as const) {
  for (const width of [390, 768, 1440]) {
    test(`permission restoration ${locale} ${width}`, async ({ page, baseURL }) => {
      await page
        .context()
        .addCookies([
          { name: "NEXT_LOCALE", value: locale, url: baseURL ?? "http://localhost:3100" },
        ]);
      await page.setViewportSize({ width, height: 950 });
      await openInteractive(page, "/dev/ui/pages/plugin-permission-restore");
      const copy = messages.admin.extensions.approve.restore;
      const batch = page.getByRole("button", { name: copy.all });
      await expect(batch).toBeVisible();
      await expect(page.getByText(copy.mark, { exact: true })).toHaveCount(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      await batch.scrollIntoViewIfNeeded();
      await expect(page).toHaveScreenshot(`permission-restore-${locale}-${width}.png`, {
        fullPage: true,
      });
      await batch.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("button", { name: copy.confirm })).toBeDisabled();
      await expect(dialog.getByRole("checkbox")).not.toBeChecked();
      await expect(page).toHaveScreenshot(`permission-restore-confirm-${locale}-${width}.png`);
    });
  }
}
