import { expect, test } from "@playwright/test";
import { openInteractive } from "./reference-page";

test.use({ locale: "en", reducedMotion: "reduce" });

for (const [width, height] of [
  [640, 356],
  [1280, 713],
] as const) {
  for (const forcedColors of ["none", "active"] as const) {
    test(`band header keeps the Rename outline at ${width}px (forced colors ${forcedColors})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ forcedColors });
      await openInteractive(page, "/dev/ui/pages/device-owner");
      await page.evaluate(() => document.fonts.ready);

      const head = page.locator('[data-part="template-head"][data-band="true"]');
      const rename = head.getByRole("button", { name: "Rename" });
      const body = page.locator(".cb-body-content");
      const layout = async () => ({
        header: await head.getByRole("navigation").boundingBox(),
        button: await rename.boundingBox(),
        content: await body.boundingBox(),
        scroll: await head.evaluate((el) => [
          el.scrollLeft,
          el.scrollTop,
          window.scrollX,
          window.scrollY,
        ]),
        bodyScroll: await body.evaluate((el) => [el.scrollLeft, el.scrollTop]),
      });
      const before = await layout();
      await head.getByRole("link", { name: "Devices" }).press("Tab");
      await expect(rename).toBeFocused();
      expect(await layout()).toEqual(before);

      const edge = await rename.evaluate((el) => {
        const button = el.getBoundingClientRect();
        const head = el.closest('[data-part="template-head"]');
        const body = document.querySelector(".cb-body-content");
        if (!head || !body) throw new Error("Missing band header or body");
        const top = body.getBoundingClientRect().top;
        const hit = document.elementFromPoint(button.left + button.width / 2, top + 1);
        const style = getComputedStyle(el);
        return {
          gap: top - button.bottom,
          hitsBody: body.contains(hit),
          outline: style.outlineStyle,
          extent: Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset),
          clearance: head.getBoundingClientRect().bottom - button.bottom,
        };
      });
      expect(edge.gap).toBe(0);
      expect(edge.hitsBody).toBe(true);
      expect(edge.outline).toBe("solid");
      expect(edge.extent).toBe(4);
      expect(edge.clearance).toBeGreaterThanOrEqual(edge.extent);
    });
  }
}
