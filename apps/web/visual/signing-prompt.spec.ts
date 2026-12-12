import { expect, test } from "@playwright/test";
import { SIGNING_ROUTES } from "../src/dev/catalog/routes";
import { openInteractive } from "./reference-page";
import { heightFor } from "./size-matrix";

// Catalog fixtures are inert. Never ask a browser or OS for a real credential.
for (const route of SIGNING_ROUTES) {
  for (const width of [390, 768, 1440]) {
    for (const theme of ["light", "dark"]) {
      const name = `${route.slice("pages/".length)}-${width}-${theme}`;
      test(name, async ({ page, baseURL }) => {
        const url = baseURL ?? "http://localhost:3100";
        await page.context().addCookies([
          { name: "cb-theme", value: theme, url },
          { name: "NEXT_LOCALE", value: theme === "light" ? "en" : "zh", url },
        ]);
        await page.setViewportSize({ width, height: heightFor(width) });
        await openInteractive(page, `/dev/ui/${route}`);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        await expect(page).toHaveScreenshot(`${name}.png`, { fullPage: true });
      });
    }
  }
}
