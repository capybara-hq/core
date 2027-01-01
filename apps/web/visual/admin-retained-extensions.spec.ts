import { expect } from "@playwright/test";
import en from "../messages/en.json" with { type: "json" };
import zh from "../messages/zh.json" with { type: "json" };
import { openInteractive } from "./reference-page";
import { heightFor } from "./size-matrix";
import { test } from "./test";

const ORIGIN = `http://localhost:${process.env.CAPYBARA_VISUAL_PORT ?? "3100"}`;

for (const [locale, messages] of [
  ["en", en],
  ["zh", zh],
] as const) {
  const copy = messages.admin.extensions.dbLogin.kept;
  for (const width of [390, 768, 1440]) {
    test(`retained extension data ${locale} ${width}`, async ({ page, context }) => {
      await context.addCookies([{ name: "NEXT_LOCALE", value: locale, url: ORIGIN }]);
      await page.setViewportSize({ width, height: heightFor(width) });
      await openInteractive(page, "/dev/ui/pages/platform-plugins");
      await page.evaluate(() => document.fonts.ready);
      const section = page.getByRole("heading", { name: copy.listTitle }).locator("..");
      await expect(section.getByText(copy.state.kept, { exact: true })).toBeVisible();
      const link = section.getByRole("link", { name: copy.manage });
      if (width === 390) {
        await expect(link).toBeHidden();
        await expect(section.locator('[data-part="table-compact"]')).toBeVisible();
      } else {
        await expect(link).toHaveAttribute("href", /\/admin\/plugins\/extensions\/sandbox-docker$/);
      }
      await expect(section).toHaveScreenshot(`retained-extensions-${locale}-${width}.png`);
    });
  }
}
