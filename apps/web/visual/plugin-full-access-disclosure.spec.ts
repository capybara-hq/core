import { expect, type Page } from "@playwright/test";
import en from "../messages/en.json" with { type: "json" };
import zh from "../messages/zh.json" with { type: "json" };
import { openInteractive } from "./reference-page";
import { test } from "./test";

async function open(page: Page, baseURL: string | undefined, locale: string, width: number) {
  await page
    .context()
    .addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL ?? "http://localhost:3100" }]);
  await page.setViewportSize({ width, height: 950 });
  await openInteractive(page, "/dev/ui/pages/plugin-full-access-disclosure");
}

for (const [locale, messages] of [
  ["en", en],
  ["zh", zh],
] as const) {
  for (const width of [390, 768, 1440]) {
    test(`plugin full-access disclosure layout ${locale} ${width}`, async ({ page, baseURL }) => {
      await open(page, baseURL, locale, width);

      const copy = messages.pluginFullAccessDisclosure;
      const region = page.getByRole("region", { name: copy.title });
      await expect(region.getByText(copy.reason.host_no_isolation)).toBeVisible();
      await expect(region.getByText(copy.reason.client_code)).toBeVisible();
      await expect(region.getByText(copy.authority.super_admin)).toBeVisible();
      await expect(region.getByRole("checkbox")).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    });
    test(`plugin full-access disclosure snapshot ${locale} ${width}`, async ({ page, baseURL }) => {
      await open(page, baseURL, locale, width);
      await expect(
        page.getByRole("region", { name: messages.pluginFullAccessDisclosure.title }),
      ).toBeVisible();
      await expect(page).toHaveScreenshot(`plugin-full-access-disclosure-${locale}-${width}.png`, {
        fullPage: true,
      });
    });
  }
}
