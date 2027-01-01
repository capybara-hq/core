import { expect } from "@playwright/test";
import { openInteractive } from "./reference-page";
import { test } from "./test";

test.use({ locale: "en", reducedMotion: "reduce" });

for (const [width, height] of [
  [640, 356],
  [1280, 356],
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
      const box = before.button;
      if (!box) throw new Error("Missing Rename button");
      const x = Math.floor(box.x + box.width / 2);
      const stroke = (y: number) =>
        page.screenshot({ clip: { x: x - 10, y, width: 20, height: 1 } });
      const bottom = box.y + box.height;
      const unfocused = [await stroke(box.y), await stroke(box.y + 1)];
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
          width: style.outlineWidth,
          offset: style.outlineOffset,
          clearance: head.getBoundingClientRect().bottom - button.bottom,
        };
      });
      expect(edge.gap).toBe(0);
      expect(edge.hitsBody).toBe(true);
      expect(edge.outline).toBe("solid");
      expect(edge.width).toBe("2px");
      expect(edge.offset).toBe("-2px");
      expect(edge.clearance).toBe(0);

      // Scroll body content behind the outline and return from the first body tab.
      await page.keyboard.press("Tab");
      await expect(body.getByRole("tab", { name: "Overview" })).toBeFocused();
      await body.evaluate((el) => {
        el.scrollTop = 260;
      });
      const scrolled = await layout();
      expect(scrolled.bodyScroll).toEqual([0, 260]);
      await page.keyboard.press("Shift+Tab");
      await expect(rename).toBeFocused();
      expect(await layout()).toEqual(scrolled);

      expect(
        await body.evaluate(
          (el, point) => el.contains(document.elementFromPoint(point.x, point.y)),
          { x, y: bottom + 3 },
        ),
      ).toBe(true);
      // Compare mirrored rows. In forced colors the outline blends differently over the
      // outer border and the inner fill. Both rows must change on focus.
      for (const [inset, baseline] of unfocused.entries()) {
        const topStroke = await stroke(box.y + inset);
        expect(topStroke).not.toEqual(baseline);
        expect(await stroke(bottom - 1 - inset)).toEqual(topStroke);
      }

      await rename.evaluate((el) => el.setAttribute("disabled", ""));
      await expect(rename).not.toBeFocused();
      await expect(rename).toHaveCSS("outline-style", "none");
    });
  }
}
