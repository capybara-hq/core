import { expect } from "@playwright/test";
import { openInteractive } from "./reference-page";
import { test } from "./test";

for (const hasTouch of [false, true]) {
  test.describe(hasTouch ? "touch" : "mouse", () => {
    test.use({ hasTouch, reducedMotion: "reduce" });

    test("a long detail title leaves the immediate parent usable", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 760 });
      await openInteractive(page, "/dev/ui/stress");
      const path = page.locator(".cb-web-path");
      const parent = path.getByRole("link");
      // The stress fixture has three levels. Compact navigation keeps the nearest two.
      await expect(parent).toHaveAccessibleName("agents");
      await expect(parent).toHaveAttribute("href", "/dev/ui/templates/list");
      await expect(path.locator(":scope > span")).toHaveCount(2);
      await page.evaluate(() => document.fonts.ready);

      for (const width of [320, 390, 599]) {
        await page.setViewportSize({ width, height: 760 });
        for (const name of ["Devices", "Automations", "设备".repeat(100)]) {
          await parent.evaluate((link, label) => {
            link.textContent = label;
          }, name);
          const sizes = await parent.evaluate((link) => {
            const segment = link.parentElement;
            const row = segment?.parentElement;
            const title = row?.lastElementChild;
            if (!segment || !row || !title) throw new Error("Missing path segments");
            return {
              row: row.clientWidth,
              overflow: row.scrollWidth - row.clientWidth,
              title: title.clientWidth,
              segment: segment.clientWidth,
              link: link.clientWidth,
              height: link.clientHeight,
              truncated: link.scrollWidth > link.clientWidth,
              ellipsis: getComputedStyle(link).textOverflow,
            };
          });
          expect(sizes.overflow).toBe(0);
          expect(sizes.link).toBe(sizes.segment);
          expect(sizes.height).toBeGreaterThanOrEqual(44);
          expect(sizes.truncated).toBe(name.length > 100);
          if (sizes.truncated) {
            expect(sizes.ellipsis).toBe("ellipsis");
            expect(Math.abs(sizes.link - sizes.row * 0.44)).toBeLessThan(1);
          }
          expect(sizes.title).toBeGreaterThan(44);
          if (hasTouch) await parent.tap({ trial: true });
          else await parent.click({ trial: true });
        }
      }

      const title = path.locator(":scope > span").last();
      const before = await title.boundingBox();
      await parent.press("Tab");
      await page.keyboard.press("Shift+Tab");
      await expect(parent).toBeFocused();
      await expect(parent).toHaveAccessibleName("设备".repeat(100));
      const ring = await parent.evaluate((link) => {
        const segment = link.parentElement;
        const target =
          segment && getComputedStyle(segment).outlineStyle !== "none" ? segment : link;
        const style = getComputedStyle(target);
        return {
          width: Number.parseFloat(style.outlineWidth),
          offset: Number.parseFloat(style.outlineOffset),
        };
      });
      expect(ring.width).toBeGreaterThan(0);
      expect(ring.width + ring.offset).toBeLessThanOrEqual(0);
      expect(await title.boundingBox()).toEqual(before);

      for (const width of [600, 841]) {
        await page.setViewportSize({ width, height: 760 });
        await expect(path).toBeHidden();
      }
    });
  });
}
