import { expect, type Page } from "@playwright/test";
import en from "../messages/en.json" with { type: "json" };
import { openInteractive } from "./reference-page";
import { test } from "./test";

const copy = en.catalog.admin.permissionReview;

const VARIANTS = [
  { page: "plugin-update-ordinary", grants: 0 },
  { page: "plugin-permission-review", grants: 2 },
  { page: "plugin-update-lark", grants: 2 },
] as const;

async function open(page: Page, route: string, width: number, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL }]);
  await page.setViewportSize({ width, height: 950 });
  await openInteractive(page, `/dev/ui/pages/${route}`);
}

for (const variant of VARIANTS) {
  for (const width of [390, 768, 1440]) {
    test(`update consent ${variant.page} ${width}`, async ({ page, baseURL }) => {
      await open(page, variant.page, width, baseURL ?? "http://localhost:3100");
      const consent = page.getByRole("checkbox");
      const confirm = page.getByRole("button", { name: en.catalog.admin.review.confirm });
      // one consent, in the content (never in the collapsed details), naming what is granted
      await expect(page.getByText(copy.consentTitle, { exact: true })).toBeVisible();
      await expect(consent).toHaveCount(1);
      await expect(consent).not.toBeChecked();
      await expect(confirm).toBeDisabled();
      await expect(page.getByText(copy.consentWaitingShort)).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      await expect(page).toHaveScreenshot(`update-consent-${variant.page}-${width}.png`, {
        fullPage: true,
      });
      await consent.check();
      await expect(confirm).toBeEnabled();
    });
  }
}
