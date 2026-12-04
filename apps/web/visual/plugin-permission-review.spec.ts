import { expect, type Page, test } from "@playwright/test";
import en from "../messages/en.json" with { type: "json" };
import zh from "../messages/zh.json" with { type: "json" };
import { openInteractive } from "./reference-page";

async function open(page: Page, locale: string, width: number, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
  await page.setViewportSize({ width, height: 950 });
  await openInteractive(page, "/dev/ui/pages/plugin-permission-review");
}

for (const [locale, messages] of [
  ["en", en],
  ["zh", zh],
] as const) {
  for (const width of [390, 768, 1440]) {
    const target = `${locale} ${width}`;
    test(`plugin permission review confirmation ${target}`, async ({ page, baseURL }) => {
      await open(page, locale, width, baseURL ?? "http://localhost:3100");
      const copy = messages.catalog.admin.permissionReview;
      const confirm = page.getByRole("button", { name: messages.catalog.admin.review.confirm });
      const acknowledgements = page.getByRole("checkbox");
      await expect(page.getByRole("region", { name: copy.title })).toBeVisible();
      await expect(acknowledgements).toHaveCount(2);
      await expect(acknowledgements.nth(0)).not.toBeChecked();
      await expect(acknowledgements.nth(1)).not.toBeChecked();
      await expect(confirm).toBeDisabled();
      await expect(page.getByText("capybara doctor isolation")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      await acknowledgements.nth(0).check();
      await expect(confirm).toBeDisabled();
      await acknowledgements.nth(1).check();
      await expect(confirm).toBeEnabled();
    });
    test(`plugin permission review snapshot ${target}`, async ({ page, baseURL }) => {
      await open(page, locale, width, baseURL ?? "http://localhost:3100");
      await expect(
        page.getByRole("region", { name: messages.catalog.admin.permissionReview.title }),
      ).toBeVisible();
      await expect(page).toHaveScreenshot(`plugin-permission-review-${locale}-${width}.png`, {
        fullPage: true,
      });
    });
  }
}
