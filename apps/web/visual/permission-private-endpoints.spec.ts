import { expect, type Page } from "@playwright/test";
import { openInteractive } from "./reference-page";
import { test } from "./test";

/**
 * The private endpoint states of a permission review (#1536), one page each: every declared alias
 * configured, none configured for the plugin, and an alias listing the plugin without its
 * declaring it. The maintainer reviews these shots; the baselines come from `visual-update`.
 */
async function open(page: Page, locale: string, width: number, path: string, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
  await page.setViewportSize({ width, height: 950 });
  await openInteractive(page, path);
}

for (const state of ["configured", "missing", "undeclared"] as const) {
  for (const locale of ["zh", "en"] as const) {
    for (const width of [390, 768, 1280]) {
      test(`permission review private endpoints ${state} ${locale} ${width}`, async ({
        page,
        baseURL,
      }) => {
        await open(
          page,
          locale,
          width,
          `/dev/ui/pages/plugin-permission-endpoints-${state}`,
          baseURL ?? "http://localhost:3100",
        );
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        await expect(page).toHaveScreenshot(
          `permission-private-endpoints-${state}-${locale}-${width}.png`,
          { fullPage: true },
        );
      });
    }
  }
}
