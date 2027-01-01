import { expect, type Page } from "@playwright/test";
import en from "../messages/en.json" with { type: "json" };
import zh from "../messages/zh.json" with { type: "json" };
import { openInteractive } from "./reference-page";
import { test } from "./test";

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
      // one acknowledgement naming every realm, in the action row beside the confirm (#1512)
      const acknowledgement = page.getByRole("checkbox");
      await expect(page.getByText(copy.placementTitle, { exact: true })).toBeVisible();
      await expect(acknowledgement).toHaveCount(1);
      await expect(acknowledgement).not.toBeChecked();
      await expect(confirm).toBeDisabled();
      await expect(page.getByText("capybara doctor isolation")).toBeVisible();
      await expect(page.getByRole("link", { name: "list_events", exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      await acknowledgement.check();
      await expect(confirm).toBeEnabled();
    });
    test(`plugin permission review snapshot ${target}`, async ({ page, baseURL }) => {
      await open(page, locale, width, baseURL ?? "http://localhost:3100");
      await expect(
        page.getByText(messages.catalog.admin.permissionReview.placementTitle, { exact: true }),
      ).toBeVisible();
      await expect(page).toHaveScreenshot(`plugin-permission-review-${locale}-${width}.png`, {
        fullPage: true,
      });
    });
  }
}
