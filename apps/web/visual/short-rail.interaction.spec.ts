import { expect } from "@playwright/test";
import { openInteractive } from "./reference-page";
import { test } from "./test";

for (const hasTouch of [false, true]) {
  test.describe(hasTouch ? "touch rail" : "mouse rail", () => {
    test.use({ hasTouch, viewport: { width: 640, height: 320 } });

    test("tools and navigation scroll together between the brand and account", async ({ page }) => {
      await openInteractive(page, "/dev/ui/templates/list");
      const rail = page.locator('[data-part="sidebar"][data-mode="rail"]');
      const brand = rail.locator('[data-part="brand-row"]');
      const account = rail.locator('[data-part="account"]');
      const toggle = rail.locator('[data-part="drawer-toggle"]');
      const admin = rail.locator('[data-part="admin-entry"]');
      await expect(brand).toBeInViewport({ ratio: 1 });
      await expect(account).toBeInViewport({ ratio: 1 });
      const top = await brand.boundingBox();
      const bottom = await account.boundingBox();

      await toggle.focus();
      await expect(toggle).toBeInViewport({ ratio: 1 });
      for (const item of await rail.locator("nav a, nav button").all()) {
        await item.focus();
        await expect(item).toBeInViewport({ ratio: 1 });
      }
      await admin.focus();
      await expect(admin).toBeInViewport({ ratio: 1 });
      await expect(toggle).not.toBeInViewport();
      expect(await brand.boundingBox()).toEqual(top);
      expect(await account.boundingBox()).toEqual(bottom);

      // At normal height the nav alone scrolls, leaving the tools and admin entry pinned.
      await page.setViewportSize({ width: 640, height: 500 });
      await rail.locator('[data-part="more-toggle"]').focus();
      await expect(toggle).toBeInViewport({ ratio: 1 });
      await expect(admin).toBeInViewport({ ratio: 1 });
      await expect(account).toBeInViewport({ ratio: 1 });
    });
  });
}
